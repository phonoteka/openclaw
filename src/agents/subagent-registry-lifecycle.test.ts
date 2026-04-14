import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { onDiagnosticEvent, resetDiagnosticEventsForTest } from "../infra/diagnostic-events.js";
import { SUBAGENT_ENDED_REASON_COMPLETE } from "./subagent-lifecycle-events.js";
import { createSubagentRegistryLifecycleController } from "./subagent-registry-lifecycle.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

const taskExecutorMocks = vi.hoisted(() => ({
  completeTaskRunByRunId: vi.fn(),
  failTaskRunByRunId: vi.fn(),
  setDetachedTaskDeliveryStatusByRunId: vi.fn(),
}));

const helperMocks = vi.hoisted(() => ({
  persistSubagentSessionTiming: vi.fn(async () => {}),
  safeRemoveAttachmentsDir: vi.fn(async () => {}),
  logAnnounceGiveUp: vi.fn(),
}));

const runtimeMocks = vi.hoisted(() => ({
  log: vi.fn(),
}));

const lifecycleEventMocks = vi.hoisted(() => ({
  emitSessionLifecycleEvent: vi.fn(),
}));

const browserLifecycleCleanupMocks = vi.hoisted(() => ({
  cleanupBrowserSessionsForLifecycleEnd: vi.fn(async () => {}),
}));

vi.mock("../tasks/task-executor.js", () => ({
  completeTaskRunByRunId: taskExecutorMocks.completeTaskRunByRunId,
  failTaskRunByRunId: taskExecutorMocks.failTaskRunByRunId,
  setDetachedTaskDeliveryStatusByRunId: taskExecutorMocks.setDetachedTaskDeliveryStatusByRunId,
}));

vi.mock("../sessions/session-lifecycle-events.js", () => ({
  emitSessionLifecycleEvent: lifecycleEventMocks.emitSessionLifecycleEvent,
}));

vi.mock("../browser-lifecycle-cleanup.js", () => ({
  cleanupBrowserSessionsForLifecycleEnd:
    browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd,
}));

vi.mock("../runtime.js", () => ({
  defaultRuntime: {
    log: runtimeMocks.log,
  },
}));

vi.mock("../utils/delivery-context.js", () => ({
  normalizeDeliveryContext: (origin: unknown) => origin ?? "agent",
}));

vi.mock("./subagent-announce.js", () => ({
  captureSubagentCompletionReply: vi.fn(async () => undefined),
  runSubagentAnnounceFlow: vi.fn(async () => false),
}));

vi.mock("./subagent-registry-cleanup.js", () => ({
  resolveCleanupCompletionReason: () => SUBAGENT_ENDED_REASON_COMPLETE,
  resolveDeferredCleanupDecision: () => ({ kind: "give-up", reason: "retry-limit" }),
}));

vi.mock("./subagent-registry-completion.js", () => ({
  normalizeTerminalSubagentRunState: () => false,
  runOutcomesEqual: (left: unknown, right: unknown) =>
    JSON.stringify(left) === JSON.stringify(right),
}));

vi.mock("./subagent-registry-helpers.js", () => ({
  ANNOUNCE_COMPLETION_HARD_EXPIRY_MS: 30 * 60_000,
  ANNOUNCE_EXPIRY_MS: 5 * 60_000,
  MAX_ANNOUNCE_RETRY_COUNT: 3,
  MIN_ANNOUNCE_RETRY_DELAY_MS: 1_000,
  capFrozenResultText: (text: string) => text.trim(),
  logAnnounceGiveUp: helperMocks.logAnnounceGiveUp,
  persistSubagentSessionTiming: helperMocks.persistSubagentSessionTiming,
  resolveAnnounceRetryDelayMs: (retryCount: number) =>
    Math.min(1_000 * 2 ** Math.max(0, retryCount - 1), 8_000),
  safeRemoveAttachmentsDir: helperMocks.safeRemoveAttachmentsDir,
}));

function createRunEntry(overrides: Partial<SubagentRunRecord> = {}): SubagentRunRecord {
  return {
    runId: "run-1",
    childSessionKey: "agent:main:subagent:child",
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    task: "finish the task",
    cleanup: "keep",
    createdAt: 1_000,
    startedAt: 2_000,
    ...overrides,
  };
}

function createLifecycleController({
  entry,
  runs = new Map([[entry.runId, entry]]),
  ...overrides
}: {
  entry: SubagentRunRecord;
  runs?: Map<string, SubagentRunRecord>;
} & Partial<Parameters<typeof createSubagentRegistryLifecycleController>[0]>) {
  return createSubagentRegistryLifecycleController({
    runs,
    resumedRuns: new Set(),
    subagentAnnounceTimeoutMs: 1_000,
    persist: vi.fn(),
    clearPendingLifecycleError: vi.fn(),
    countPendingDescendantRuns: () => 0,
    suppressAnnounceForSteerRestart: () => false,
    shouldEmitEndedHookForRun: () => false,
    emitSubagentEndedHookForRun: vi.fn(async () => {}),
    notifyContextEngineSubagentEnded: vi.fn(async () => {}),
    resumeSubagentRun: vi.fn(),
    captureSubagentCompletionReply: vi.fn(async () => "final completion reply"),
    runSubagentAnnounceFlow: vi.fn(async () => true),
    warn: vi.fn(),
    ...overrides,
  });
}

describe("subagent registry lifecycle hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDiagnosticEventsForTest();
    browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd.mockClear();
  });

  it("does not reject completion when task finalization throws", async () => {
    const persist = vi.fn();
    const warn = vi.fn();
    const entry = createRunEntry();
    const runs = new Map([[entry.runId, entry]]);
    taskExecutorMocks.completeTaskRunByRunId.mockImplementation(() => {
      throw new Error("task store boom");
    });

    const controller = createLifecycleController({ entry, runs, persist, warn });

    await expect(
      controller.completeSubagentRun({
        runId: entry.runId,
        endedAt: 4_000,
        outcome: { status: "ok" },
        reason: SUBAGENT_ENDED_REASON_COMPLETE,
        triggerCleanup: false,
      }),
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      "failed to finalize subagent background task state",
      expect.objectContaining({
        error: { name: "Error", message: "task store boom" },
        runId: "***",
        childSessionKey: "agent:main:…",
        outcomeStatus: "ok",
      }),
    );
    expect(helperMocks.persistSubagentSessionTiming).toHaveBeenCalledTimes(1);
    expect(lifecycleEventMocks.emitSessionLifecycleEvent).toHaveBeenCalledWith({
      sessionKey: "agent:main:subagent:child",
      reason: "subagent-status",
      parentSessionKey: "agent:main:main",
      label: undefined,
    });
  });

  it("does not reject cleanup give-up when task delivery status update throws", async () => {
    const persist = vi.fn();
    const warn = vi.fn();
    const entry = createRunEntry({
      endedAt: 4_000,
      expectsCompletionMessage: false,
      retainAttachmentsOnKeep: true,
    });
    taskExecutorMocks.setDetachedTaskDeliveryStatusByRunId.mockImplementation(() => {
      throw new Error("delivery state boom");
    });

    const controller = createLifecycleController({
      entry,
      persist,
      captureSubagentCompletionReply: vi.fn(async () => undefined),
      warn,
    });

    await expect(
      controller.finalizeResumedAnnounceGiveUp({
        runId: entry.runId,
        entry,
        reason: "retry-limit",
      }),
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      "failed to update subagent background task delivery state",
      expect.objectContaining({
        error: { name: "Error", message: "delivery state boom" },
        runId: "***",
        childSessionKey: "agent:main:…",
        deliveryStatus: "failed",
      }),
    );
    expect(entry.cleanupCompletedAt).toBeTypeOf("number");
    expect(persist).toHaveBeenCalled();
  });

  it("cleans up tracked browser sessions before subagent cleanup flow", async () => {
    const persist = vi.fn();
    const entry = createRunEntry({
      expectsCompletionMessage: false,
    });
    const runSubagentAnnounceFlow = vi.fn(async () => true);

    const controller = createLifecycleController({ entry, persist, runSubagentAnnounceFlow });

    await expect(
      controller.completeSubagentRun({
        runId: entry.runId,
        endedAt: 4_000,
        outcome: { status: "ok" },
        reason: SUBAGENT_ENDED_REASON_COMPLETE,
        triggerCleanup: true,
      }),
    ).resolves.toBeUndefined();

    expect(browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd).toHaveBeenCalledWith(
      {
        sessionKeys: [entry.childSessionKey],
        onWarn: expect.any(Function),
      },
    );
    expect(runSubagentAnnounceFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        childSessionKey: entry.childSessionKey,
      }),
    );
  });

  it("emits durable terminal diagnostic before announce attempt behind flag", async () => {
    const previousFlag = process.env.OPENCLAW_SUBAGENT_TERMINAL_ORDER_DIAG;
    process.env.OPENCLAW_SUBAGENT_TERMINAL_ORDER_DIAG = "1";
    const events: Array<Record<string, unknown>> = [];
    const stop = onDiagnosticEvent((event) => {
      events.push(event as unknown as Record<string, unknown>);
    });

    try {
      const persist = vi.fn();
      const entry = createRunEntry({
        runId: "run-terminal-order",
        requesterSessionKey: "agent:main:parent",
        requesterDisplayKey: "parent",
        childSessionKey: "agent:main:subagent:terminal-child",
        expectsCompletionMessage: true,
      });
      const runSubagentAnnounceFlow = vi.fn(async () => true);

      const controller = createLifecycleController({
        entry,
        persist,
        runSubagentAnnounceFlow,
      });

      await expect(
        controller.completeSubagentRun({
          runId: entry.runId,
          endedAt: 4_000,
          outcome: { status: "ok" },
          reason: SUBAGENT_ENDED_REASON_COMPLETE,
          triggerCleanup: true,
        }),
      ).resolves.toBeUndefined();

      expect(runSubagentAnnounceFlow).toHaveBeenCalledTimes(1);
      const orderEvents = events.filter((event) => event.type === "subagent.terminal.order");
      expect(orderEvents.map((event) => event.phase)).toEqual([
        "durable-commit",
        "announce-attempt",
      ]);
      expect(orderEvents[0]).toMatchObject({
        childRunId: "run-terminal-order",
        parentRunId: "agent:main:parent",
        requesterSessionKey: "agent:main:parent",
        childSessionKey: "agent:main:subagent:terminal-child",
        completionSignalStatus: "persisted",
        terminalStatus: "ok",
      });
      const terminalEvents = events.filter((event) => event.type === "subagent.terminal");
      expect(terminalEvents).toEqual([
        expect.objectContaining({
          parentRunId: "agent:main:parent",
          subagentRunId: "run-terminal-order",
          requesterSessionKey: "agent:main:parent",
          childSessionKey: "agent:main:subagent:terminal-child",
          terminalStatus: "completed",
          endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
          endedAt: 4_000,
          outputSummary: "final completion reply",
          completionSignalStatus: "persisted",
          completionSignalPath: "runtime-event",
          idempotencyKey: "subagent-terminal:agent:main:parent:run-terminal-order",
        }),
      ]);
    } finally {
      stop();
      resetDiagnosticEventsForTest();
      if (previousFlag === undefined) {
        delete process.env.OPENCLAW_SUBAGENT_TERMINAL_ORDER_DIAG;
      } else {
        process.env.OPENCLAW_SUBAGENT_TERMINAL_ORDER_DIAG = previousFlag;
      }
    }
  });

  it("emits subagent terminal diagnostic only once when completion is replayed", async () => {
    const events: Array<Record<string, unknown>> = [];
    const stop = onDiagnosticEvent((event) => {
      events.push(event as unknown as Record<string, unknown>);
    });

    try {
      const persist = vi.fn();
      const entry = createRunEntry({
        runId: "run-terminal-replay",
        requesterSessionKey: "agent:main:parent",
        requesterDisplayKey: "parent",
        childSessionKey: "agent:main:subagent:terminal-replay-child",
        expectsCompletionMessage: false,
      });
      const controller = createLifecycleController({
        entry,
        persist,
        runSubagentAnnounceFlow: vi.fn(async () => false),
      });
      const completeParams = {
        runId: entry.runId,
        endedAt: 4_000,
        outcome: { status: "ok" } as const,
        reason: SUBAGENT_ENDED_REASON_COMPLETE,
        triggerCleanup: false,
      };

      await controller.completeSubagentRun(completeParams);
      await controller.completeSubagentRun(completeParams);

      const terminalEvents = events.filter((event) => event.type === "subagent.terminal");
      expect(terminalEvents).toEqual([
        expect.objectContaining({
          subagentRunId: "run-terminal-replay",
          idempotencyKey: "subagent-terminal:agent:main:parent:run-terminal-replay",
        }),
      ]);
      expect(entry.terminalDiagnosticEmittedAt).toBeTypeOf("number");
    } finally {
      stop();
      resetDiagnosticEventsForTest();
    }
  });

  it("shadow-writes idempotent parent inbox terminal items behind flag without changing announce", async () => {
    const previousFlag = process.env.OPENCLAW_PARENT_INBOX_SHADOW;
    const previousStateDir = process.env.OPENCLAW_STATE_DIR;
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-parent-inbox-"));
    process.env.OPENCLAW_PARENT_INBOX_SHADOW = "1";
    process.env.OPENCLAW_STATE_DIR = stateDir;

    try {
      const persist = vi.fn();
      const entry = createRunEntry({
        runId: "run-parent-inbox",
        requesterSessionKey: "agent:main:parent",
        requesterDisplayKey: "parent",
        childSessionKey: "agent:main:subagent:inbox-child",
        expectsCompletionMessage: true,
      });
      const runSubagentAnnounceFlow = vi.fn(async () => true);

      const controller = createLifecycleController({
        entry,
        persist,
        runSubagentAnnounceFlow,
      });

      await controller.completeSubagentRun({
        runId: entry.runId,
        endedAt: 4_000,
        outcome: { status: "ok" },
        reason: SUBAGENT_ENDED_REASON_COMPLETE,
        triggerCleanup: true,
      });
      await controller.completeSubagentRun({
        runId: entry.runId,
        endedAt: 4_000,
        outcome: { status: "ok" },
        reason: SUBAGENT_ENDED_REASON_COMPLETE,
        triggerCleanup: true,
      });

      expect(runSubagentAnnounceFlow).toHaveBeenCalledTimes(1);

      const projectionPath = path.join(stateDir, "projections", "parent-inbox.json");
      const projection = JSON.parse(await fs.readFile(projectionPath, "utf8")) as {
        items: Record<
          string,
          {
            parentRunId: string;
            subagentRunId: string;
            terminalStatus: string;
            endedReason: string;
            endedAt: string;
            outputSummary: string;
            idempotencyKey: string;
          }
        >;
      };
      const items = Object.values(projection.items);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        parentRunId: "agent:main:parent",
        subagentRunId: "run-parent-inbox",
        terminalStatus: "completed",
        endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
        endedAt: "1970-01-01T00:00:04.000Z",
        outputSummary: "final completion reply",
        idempotencyKey: "subagent-terminal:agent:main:parent:run-parent-inbox",
      });
    } finally {
      if (previousFlag === undefined) {
        delete process.env.OPENCLAW_PARENT_INBOX_SHADOW;
      } else {
        process.env.OPENCLAW_PARENT_INBOX_SHADOW = previousFlag;
      }
      if (previousStateDir === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = previousStateDir;
      }
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("does not wait for a completion reply when the run does not expect one", async () => {
    const entry = createRunEntry({
      expectsCompletionMessage: false,
    });
    const captureSubagentCompletionReply = vi.fn(async () => undefined);

    const controller = createLifecycleController({
      entry,
      captureSubagentCompletionReply,
      runSubagentAnnounceFlow: vi.fn(async () => false),
    });

    await expect(
      controller.completeSubagentRun({
        runId: entry.runId,
        endedAt: 4_000,
        outcome: { status: "ok" },
        reason: SUBAGENT_ENDED_REASON_COMPLETE,
        triggerCleanup: false,
      }),
    ).resolves.toBeUndefined();

    expect(captureSubagentCompletionReply).toHaveBeenCalledWith(entry.childSessionKey, {
      waitForReply: false,
    });
  });

  it("does not re-run announce flow after completion was already delivered", async () => {
    const entry = createRunEntry({
      completionAnnouncedAt: 3_500,
      endedAt: 4_000,
    });
    const persist = vi.fn();
    const runSubagentAnnounceFlow = vi.fn(async () => true);
    const notifyContextEngineSubagentEnded = vi.fn(async () => {});

    const controller = createLifecycleController({
      entry,
      persist,
      notifyContextEngineSubagentEnded,
      runSubagentAnnounceFlow,
    });

    await expect(
      controller.completeSubagentRun({
        runId: entry.runId,
        endedAt: 4_000,
        outcome: { status: "ok" },
        reason: SUBAGENT_ENDED_REASON_COMPLETE,
        triggerCleanup: true,
      }),
    ).resolves.toBeUndefined();

    expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
    expect(typeof entry.cleanupCompletedAt).toBe("number");
    expect(entry.cleanupCompletedAt).toBeGreaterThan(0);
    expect(notifyContextEngineSubagentEnded).toHaveBeenCalledWith({
      childSessionKey: entry.childSessionKey,
      reason: "completed",
      workspaceDir: entry.workspaceDir,
    });
    expect(persist).toHaveBeenCalled();
  });

  it("emits ended hook while retrying cleanup after completion was already delivered", async () => {
    const entry = createRunEntry({
      completionAnnouncedAt: 3_500,
      endedAt: 4_000,
      expectsCompletionMessage: true,
    });
    const emitSubagentEndedHookForRun = vi.fn(async () => {});

    const controller = createLifecycleController({
      entry,
      shouldEmitEndedHookForRun: () => true,
      emitSubagentEndedHookForRun,
    });

    await expect(
      controller.completeSubagentRun({
        runId: entry.runId,
        endedAt: 4_000,
        outcome: { status: "ok" },
        reason: SUBAGENT_ENDED_REASON_COMPLETE,
        triggerCleanup: true,
      }),
    ).resolves.toBeUndefined();

    expect(emitSubagentEndedHookForRun).toHaveBeenCalledTimes(1);
    expect(emitSubagentEndedHookForRun).toHaveBeenCalledWith({
      entry,
      reason: SUBAGENT_ENDED_REASON_COMPLETE,
      sendFarewell: true,
    });
  });

  it("produces valid cleanupCompletedAt on give-up path when completionAnnouncedAt is undefined", async () => {
    const persist = vi.fn();
    const entry = createRunEntry({
      endedAt: 4_000,
      expectsCompletionMessage: false,
      retainAttachmentsOnKeep: true,
    });

    const controller = createLifecycleController({
      entry,
      persist,
      captureSubagentCompletionReply: vi.fn(async () => undefined),
    });

    expect(entry.completionAnnouncedAt).toBeUndefined();

    await controller.finalizeResumedAnnounceGiveUp({
      runId: entry.runId,
      entry,
      reason: "retry-limit",
    });

    expect(entry.cleanupCompletedAt).toBeTypeOf("number");
    expect(Number.isNaN(entry.cleanupCompletedAt)).toBe(false);
  });

  it("continues cleanup when delivery-status persistence throws after announce delivery", async () => {
    const persist = vi.fn();
    const warn = vi.fn();
    const emitSubagentEndedHookForRun = vi.fn(async () => {});
    const entry = createRunEntry({
      endedAt: 4_000,
      expectsCompletionMessage: false,
      retainAttachmentsOnKeep: false,
    });
    taskExecutorMocks.setDetachedTaskDeliveryStatusByRunId.mockImplementation(() => {
      throw new Error("delivery status boom");
    });

    const controller = createLifecycleController({
      entry,
      persist,
      shouldEmitEndedHookForRun: () => true,
      emitSubagentEndedHookForRun,
      warn,
    });

    await expect(
      controller.completeSubagentRun({
        runId: entry.runId,
        endedAt: 4_000,
        outcome: { status: "ok" },
        reason: SUBAGENT_ENDED_REASON_COMPLETE,
        triggerCleanup: true,
      }),
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      "failed to update subagent background task delivery state",
      expect.objectContaining({
        error: { name: "Error", message: "delivery status boom" },
        deliveryStatus: "delivered",
      }),
    );
    expect(emitSubagentEndedHookForRun).toHaveBeenCalledTimes(1);
    expect(helperMocks.safeRemoveAttachmentsDir).toHaveBeenCalledTimes(1);
    expect(entry.cleanupCompletedAt).toBeTypeOf("number");
    expect(persist).toHaveBeenCalled();
  });

  it("skips browser cleanup when steer restart suppresses cleanup flow", async () => {
    const entry = createRunEntry({
      expectsCompletionMessage: false,
    });
    const runSubagentAnnounceFlow = vi.fn(async () => true);

    const controller = createLifecycleController({
      entry,
      suppressAnnounceForSteerRestart: () => true,
      runSubagentAnnounceFlow,
    });

    await expect(
      controller.completeSubagentRun({
        runId: entry.runId,
        endedAt: 4_000,
        outcome: { status: "ok" },
        reason: SUBAGENT_ENDED_REASON_COMPLETE,
        triggerCleanup: true,
      }),
    ).resolves.toBeUndefined();

    expect(
      browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd,
    ).not.toHaveBeenCalled();
    expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
  });

  it("recovers parent-visible terminal completion from authoritative inbox when announce fails", async () => {
    const previousAuthoritativeFlag = process.env.OPENCLAW_PARENT_INBOX_AUTHORITATIVE;
    const previousStateDir = process.env.OPENCLAW_STATE_DIR;
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-parent-inbox-auth-"));
    process.env.OPENCLAW_PARENT_INBOX_AUTHORITATIVE = "1";
    process.env.OPENCLAW_STATE_DIR = stateDir;

    try {
      const persist = vi.fn();
      const entry = createRunEntry({
        runId: "run-parent-inbox-authoritative",
        requesterSessionKey: "agent:main:parent",
        requesterDisplayKey: "parent",
        childSessionKey: "agent:main:subagent:inbox-authoritative-child",
        expectsCompletionMessage: true,
      });
      const runSubagentAnnounceFlow = vi.fn(async () => false);

      const controller = createLifecycleController({
        entry,
        persist,
        runSubagentAnnounceFlow,
      });

      await controller.completeSubagentRun({
        runId: entry.runId,
        endedAt: 5_000,
        outcome: { status: "ok" },
        reason: SUBAGENT_ENDED_REASON_COMPLETE,
        triggerCleanup: true,
      });

      await vi.waitFor(() => {
        expect(entry.completionAnnouncedAt).toBeTypeOf("number");
      });

      expect(runSubagentAnnounceFlow).toHaveBeenCalledTimes(1);
      expect(taskExecutorMocks.setDetachedTaskDeliveryStatusByRunId).toHaveBeenCalledWith({
        runId: "run-parent-inbox-authoritative",
        runtime: "subagent",
        sessionKey: "agent:main:subagent:inbox-authoritative-child",
        deliveryStatus: "delivered",
      });
      expect(entry.completionSignalStatus).toBe("delivered");
      expect(entry.completionSignalPath).toBe("external-delivery");

      await controller.completeSubagentRun({
        runId: entry.runId,
        endedAt: 5_000,
        outcome: { status: "ok" },
        reason: SUBAGENT_ENDED_REASON_COMPLETE,
        triggerCleanup: true,
      });

      expect(runSubagentAnnounceFlow).toHaveBeenCalledTimes(1);
      const projectionPath = path.join(stateDir, "projections", "parent-inbox.json");
      const projection = JSON.parse(await fs.readFile(projectionPath, "utf8")) as {
        items: Record<string, unknown>;
      };
      expect(Object.keys(projection.items)).toEqual([
        "subagent-terminal:agent:main:parent:run-parent-inbox-authoritative",
      ]);
    } finally {
      if (previousAuthoritativeFlag === undefined) {
        delete process.env.OPENCLAW_PARENT_INBOX_AUTHORITATIVE;
      } else {
        process.env.OPENCLAW_PARENT_INBOX_AUTHORITATIVE = previousAuthoritativeFlag;
      }
      if (previousStateDir === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = previousStateDir;
      }
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });
});
