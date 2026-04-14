import { afterEach, describe, expect, it, vi } from "vitest";
import { importFreshModule } from "../../../test/helpers/import-fresh.js";
import {
  onDiagnosticEvent,
  resetDiagnosticEventsForTest,
  type DiagnosticEvent,
} from "../../infra/diagnostic-events.js";
import {
  __testing,
  abortEmbeddedPiRun,
  clearActiveEmbeddedRun,
  completePendingEmbeddedRun,
  consumeEmbeddedRunModelSwitch,
  getActiveEmbeddedRunSnapshot,
  requestEmbeddedRunModelSwitch,
  setActiveEmbeddedRun,
  updateActiveEmbeddedRunSnapshot,
  waitForActiveEmbeddedRuns,
  waitForEmbeddedPiRunEnd,
} from "./runs.js";

type RunHandle = Parameters<typeof setActiveEmbeddedRun>[1];

function createRunHandle(
  overrides: { isCompacting?: boolean; isRetrying?: boolean; abort?: () => void } = {},
): RunHandle {
  const abort = overrides.abort ?? (() => {});
  return {
    queueMessage: async () => {},
    isStreaming: () => true,
    isCompacting: () => overrides.isCompacting ?? false,
    isRetrying: () => overrides.isRetrying ?? false,
    abort,
  };
}

describe("pi-embedded runner run registry", () => {
  afterEach(() => {
    __testing.resetActiveEmbeddedRuns();
    resetDiagnosticEventsForTest();
    vi.restoreAllMocks();
  });

  it("aborts only compacting runs in compacting mode", () => {
    const abortCompacting = vi.fn();
    const abortNormal = vi.fn();

    setActiveEmbeddedRun(
      "session-compacting",
      createRunHandle({ isCompacting: true, abort: abortCompacting }),
    );

    setActiveEmbeddedRun("session-normal", createRunHandle({ abort: abortNormal }));

    const aborted = abortEmbeddedPiRun(undefined, { mode: "compacting" });
    expect(aborted).toBe(true);
    expect(abortCompacting).toHaveBeenCalledTimes(1);
    expect(abortNormal).not.toHaveBeenCalled();
  });

  it("aborts every active run in all mode", () => {
    const abortA = vi.fn();
    const abortB = vi.fn();

    setActiveEmbeddedRun("session-a", createRunHandle({ isCompacting: true, abort: abortA }));

    setActiveEmbeddedRun("session-b", createRunHandle({ abort: abortB }));

    const aborted = abortEmbeddedPiRun(undefined, { mode: "all" });
    expect(aborted).toBe(true);
    expect(abortA).toHaveBeenCalledTimes(1);
    expect(abortB).toHaveBeenCalledTimes(1);
  });

  it("waits for active runs to drain", async () => {
    vi.useFakeTimers();
    try {
      const handle = createRunHandle();
      setActiveEmbeddedRun("session-a", handle);
      setTimeout(() => {
        clearActiveEmbeddedRun("session-a", handle);
      }, 500);

      const waitPromise = waitForActiveEmbeddedRuns(1_000, { pollMs: 100 });
      await vi.advanceTimersByTimeAsync(500);
      const result = await waitPromise;

      expect(result.drained).toBe(true);
    } finally {
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it("returns drained=false when timeout elapses", async () => {
    vi.useFakeTimers();
    try {
      setActiveEmbeddedRun("session-a", createRunHandle());

      const waitPromise = waitForActiveEmbeddedRuns(1_000, { pollMs: 100 });
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await waitPromise;
      expect(result.drained).toBe(false);
    } finally {
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it("shares active run state across distinct module instances", async () => {
    const runsA = await importFreshModule<typeof import("./runs.js")>(
      import.meta.url,
      "./runs.js?scope=shared-a",
    );
    const runsB = await importFreshModule<typeof import("./runs.js")>(
      import.meta.url,
      "./runs.js?scope=shared-b",
    );
    const handle = createRunHandle();

    runsA.__testing.resetActiveEmbeddedRuns();
    runsB.__testing.resetActiveEmbeddedRuns();

    try {
      runsA.setActiveEmbeddedRun("session-shared", handle);
      expect(runsB.isEmbeddedPiRunActive("session-shared")).toBe(true);

      runsB.clearActiveEmbeddedRun("session-shared", handle);
      expect(runsA.isEmbeddedPiRunActive("session-shared")).toBe(false);
    } finally {
      runsA.__testing.resetActiveEmbeddedRuns();
      runsB.__testing.resetActiveEmbeddedRuns();
    }
  });

  it("tracks and clears per-session transcript snapshots for active runs", () => {
    const handle = createRunHandle();

    setActiveEmbeddedRun("session-snapshot", handle);
    updateActiveEmbeddedRunSnapshot("session-snapshot", {
      transcriptLeafId: "assistant-1",
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }],
      inFlightPrompt: "keep going",
    });
    expect(getActiveEmbeddedRunSnapshot("session-snapshot")).toEqual({
      transcriptLeafId: "assistant-1",
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }],
      inFlightPrompt: "keep going",
    });

    clearActiveEmbeddedRun("session-snapshot", handle);
    expect(getActiveEmbeddedRunSnapshot("session-snapshot")).toBeUndefined();
  });

  it("does not emit logical run_completed when clearing an attempt that is compacting for retry", () => {
    const events: DiagnosticEvent[] = [];
    const stop = onDiagnosticEvent((event) => {
      if (event.type === "session.state") {
        events.push(event);
      }
    });
    const handle = createRunHandle({ isCompacting: true });

    try {
      setActiveEmbeddedRun("session-compaction-retry", handle, "agent:main:subagent:retry");
      clearActiveEmbeddedRun("session-compaction-retry", handle, "agent:main:subagent:retry");
    } finally {
      stop();
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.state",
        state: "processing",
        reason: "run_started",
      }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({
        type: "session.state",
        state: "idle",
        reason: "run_completed",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.state",
        state: "processing",
        reason: "attempt_completed_compaction_retry",
        terminal: false,
      }),
    );
  });

  it("emits stable logical run id and distinct attempt ids across compaction retry", () => {
    const events: DiagnosticEvent[] = [];
    const stop = onDiagnosticEvent((event) => {
      if (event.type === "session.state") {
        events.push(event);
      }
    });
    const retryingHandle = createRunHandle({ isCompacting: true });
    const terminalHandle = createRunHandle({ isCompacting: false });

    try {
      setActiveEmbeddedRun("session-v2-retry", retryingHandle, "agent:main:retry-v2");
      clearActiveEmbeddedRun("session-v2-retry", retryingHandle, "agent:main:retry-v2");
      setActiveEmbeddedRun("session-v2-retry", terminalHandle, "agent:main:retry-v2");
      clearActiveEmbeddedRun("session-v2-retry", terminalHandle, "agent:main:retry-v2");
    } finally {
      stop();
    }

    const retryClear = events.find(
      (event) => event.reason === "attempt_completed_compaction_retry",
    );
    const finalClear = events.find((event) => event.reason === "run_completed");

    expect(retryClear).toMatchObject({
      logicalRunId: "embedded:session-v2-retry",
      attemptId: "embedded:session-v2-retry:attempt:1",
      terminal: false,
    });
    expect(finalClear).toMatchObject({
      logicalRunId: "embedded:session-v2-retry",
      attemptId: "embedded:session-v2-retry:attempt:2",
      terminal: true,
    });
  });

  it("keeps logical run open when an attempt finished but outer retry is pending", () => {
    const events: DiagnosticEvent[] = [];
    const stop = onDiagnosticEvent((event) => {
      if (event.type === "session.state") {
        events.push(event);
      }
    });
    const retryingHandle = createRunHandle({ isRetrying: true });
    const terminalHandle = createRunHandle({ isRetrying: false });

    try {
      setActiveEmbeddedRun("session-outer-retry", retryingHandle, "agent:main:outer-retry");
      clearActiveEmbeddedRun("session-outer-retry", retryingHandle, "agent:main:outer-retry");
      setActiveEmbeddedRun("session-outer-retry", terminalHandle, "agent:main:outer-retry");
      clearActiveEmbeddedRun("session-outer-retry", terminalHandle, "agent:main:outer-retry");
    } finally {
      stop();
    }

    const retryClear = events.find((event) => event.reason === "attempt_completed_retry_pending");
    const finalClear = events.find((event) => event.reason === "run_completed");

    expect(retryClear).toMatchObject({
      state: "processing",
      logicalRunId: "embedded:session-outer-retry",
      attemptId: "embedded:session-outer-retry:attempt:1",
      terminal: false,
    });
    expect(finalClear).toMatchObject({
      state: "idle",
      logicalRunId: "embedded:session-outer-retry",
      attemptId: "embedded:session-outer-retry:attempt:2",
      terminal: true,
    });
  });

  it("can terminally complete a logical run left pending by an outer retry", () => {
    const events: DiagnosticEvent[] = [];
    const stop = onDiagnosticEvent((event) => {
      if (event.type === "session.state") {
        events.push(event);
      }
    });
    const retryingHandle = createRunHandle({ isRetrying: true });

    try {
      setActiveEmbeddedRun("session-retry-failed", retryingHandle, "agent:main:retry-failed");
      clearActiveEmbeddedRun("session-retry-failed", retryingHandle, "agent:main:retry-failed");
      expect(completePendingEmbeddedRun("session-retry-failed", "agent:main:retry-failed")).toBe(
        true,
      );
    } finally {
      stop();
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        state: "processing",
        reason: "attempt_completed_retry_pending",
        terminal: false,
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        state: "idle",
        reason: "run_completed",
        logicalRunId: "embedded:session-retry-failed",
        attemptId: "embedded:session-retry-failed:attempt:1",
        terminal: true,
      }),
    );
  });

  it("keeps strict logical-run waiters pending across compaction retry attempt cleanup", async () => {
    vi.useFakeTimers();
    const priorStrict = process.env.OPENCLAW_LOGICAL_RUN_TERMINAL_STRICT;
    process.env.OPENCLAW_LOGICAL_RUN_TERMINAL_STRICT = "1";
    try {
      const retryingHandle = createRunHandle({ isCompacting: true });
      setActiveEmbeddedRun("session-strict-retry", retryingHandle, "agent:main:strict-retry");

      let waitResult: boolean | undefined;
      const waitPromise = waitForEmbeddedPiRunEnd("session-strict-retry", 1_000).then((result) => {
        waitResult = result;
        return result;
      });

      clearActiveEmbeddedRun("session-strict-retry", retryingHandle, "agent:main:strict-retry");
      await Promise.resolve();
      expect(waitResult).toBeUndefined();

      const terminalHandle = createRunHandle({ isCompacting: false });
      setActiveEmbeddedRun("session-strict-retry", terminalHandle, "agent:main:strict-retry");
      clearActiveEmbeddedRun("session-strict-retry", terminalHandle, "agent:main:strict-retry");

      await expect(waitPromise).resolves.toBe(true);
    } finally {
      if (priorStrict === undefined) {
        delete process.env.OPENCLAW_LOGICAL_RUN_TERMINAL_STRICT;
      } else {
        process.env.OPENCLAW_LOGICAL_RUN_TERMINAL_STRICT = priorStrict;
      }
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it("emits terminal run_completed when clearing a non-retrying run", () => {
    const events: DiagnosticEvent[] = [];
    const stop = onDiagnosticEvent((event) => {
      if (event.type === "session.state") {
        events.push(event);
      }
    });
    const handle = createRunHandle({ isCompacting: false });

    try {
      setActiveEmbeddedRun("session-terminal", handle, "agent:main:terminal");
      clearActiveEmbeddedRun("session-terminal", handle, "agent:main:terminal");
    } finally {
      stop();
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.state",
        state: "idle",
        reason: "run_completed",
        terminal: true,
      }),
    );
  });

  it("stores and consumes pending live model switch requests", () => {
    expect(
      requestEmbeddedRunModelSwitch("session-switch", {
        provider: "openai",
        model: "gpt-5.4",
      }),
    ).toBe(true);

    expect(consumeEmbeddedRunModelSwitch("session-switch")).toEqual({
      provider: "openai",
      model: "gpt-5.4",
      authProfileId: undefined,
      authProfileIdSource: undefined,
    });
    expect(consumeEmbeddedRunModelSwitch("session-switch")).toBeUndefined();
  });

  it("drops pending live model switch requests when the run clears", () => {
    const handle = createRunHandle();
    setActiveEmbeddedRun("session-clear-switch", handle);
    requestEmbeddedRunModelSwitch("session-clear-switch", {
      provider: "openai",
      model: "gpt-5.4",
    });

    clearActiveEmbeddedRun("session-clear-switch", handle);

    expect(consumeEmbeddedRunModelSwitch("session-clear-switch")).toBeUndefined();
  });
});
