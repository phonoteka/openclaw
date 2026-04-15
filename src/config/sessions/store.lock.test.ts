import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearSessionStoreCacheForTest,
  resetSessionStoreLockRuntimeForTests,
  setSessionWriteLockAcquirerForTests,
  withSessionStoreLockForTest,
} from "./store.js";

const acquireSessionWriteLockMock = vi.hoisted(() =>
  vi.fn(async () => ({ release: vi.fn(async () => {}) })),
);

describe("withSessionStoreLock", () => {
  beforeEach(() => {
    acquireSessionWriteLockMock.mockClear();
    setSessionWriteLockAcquirerForTests(acquireSessionWriteLockMock);
  });

  afterEach(() => {
    clearSessionStoreCacheForTest();
    resetSessionStoreLockRuntimeForTests();
    vi.restoreAllMocks();
  });

  it("derives session lock hold time from the store lock timeout", async () => {
    await withSessionStoreLockForTest("/tmp/openclaw-store.json", async () => {}, {
      timeoutMs: 10_000,
    });

    expect(acquireSessionWriteLockMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionFile: "/tmp/openclaw-store.json",
        staleMs: 30_000,
        maxHoldMs: 15_000,
      }),
    );
    const [{ timeoutMs }] = acquireSessionWriteLockMock.mock.calls[0] ?? [{}];
    expect(timeoutMs).toBeGreaterThanOrEqual(9_900);
    expect(timeoutMs).toBeLessThanOrEqual(10_000);
  });

  it("leaves the session lock hold time unset when store locking has no timeout", async () => {
    await withSessionStoreLockForTest("/tmp/openclaw-store.json", async () => {}, {
      timeoutMs: 0,
    });

    expect(acquireSessionWriteLockMock).toHaveBeenCalledWith({
      sessionFile: "/tmp/openclaw-store.json",
      timeoutMs: Number.POSITIVE_INFINITY,
      staleMs: 30_000,
      maxHoldMs: undefined,
    });
  });

  it("counts time spent waiting in the in-process queue against the lock timeout", async () => {
    let releaseFirst: (() => void) | undefined;
    const first = withSessionStoreLockForTest(
      "/tmp/openclaw-store.json",
      async () => {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      },
      { timeoutMs: 1_000 },
    );
    const second = withSessionStoreLockForTest("/tmp/openclaw-store.json", async () => "second", {
      timeoutMs: 1,
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseFirst?.();
    await first;
    await expect(second).rejects.toThrow("timeout waiting for session store lock");
    expect(acquireSessionWriteLockMock).toHaveBeenCalledTimes(1);
  });
});
