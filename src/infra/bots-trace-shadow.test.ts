import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getBotsTraceShadowEventsForTest,
  installBotsTraceShadowDiagnosticListener,
  recordBotsTraceShadowForOpenClawRuntimeEvent,
  resolveBotsTraceShadowPath,
  resetBotsTraceShadowForTest,
} from "./bots-trace-shadow.js";
import { emitDiagnosticEvent, resetDiagnosticEventsForTest } from "./diagnostic-events.js";

describe("Bots trace shadow adapter", () => {
  const originalFlag = process.env.OPENCLAW_BOTS_TRACE_SHADOW;
  const originalFileFlag = process.env.OPENCLAW_BOTS_TRACE_SHADOW_FILE;
  const originalPath = process.env.OPENCLAW_BOTS_TRACE_SHADOW_PATH;
  const originalStateDir = process.env.OPENCLAW_STATE_DIR;
  const originalRuntimeEventIdsV2 = process.env.OPENCLAW_RUNTIME_EVENT_IDS_V2;
  const originalCanonicalBridge = process.env.OPENCLAW_BOTS_CANONICAL_EVENT_BRIDGE;
  const tempDirs: string[] = [];

  beforeEach(() => {
    resetDiagnosticEventsForTest();
    resetBotsTraceShadowForTest();
    installBotsTraceShadowDiagnosticListener();
    delete process.env.OPENCLAW_BOTS_TRACE_SHADOW;
    delete process.env.OPENCLAW_BOTS_TRACE_SHADOW_FILE;
    delete process.env.OPENCLAW_BOTS_TRACE_SHADOW_PATH;
    delete process.env.OPENCLAW_STATE_DIR;
    delete process.env.OPENCLAW_RUNTIME_EVENT_IDS_V2;
    delete process.env.OPENCLAW_BOTS_CANONICAL_EVENT_BRIDGE;
  });

  afterEach(() => {
    resetDiagnosticEventsForTest();
    resetBotsTraceShadowForTest();
    if (originalFlag === undefined) {
      delete process.env.OPENCLAW_BOTS_TRACE_SHADOW;
    } else {
      process.env.OPENCLAW_BOTS_TRACE_SHADOW = originalFlag;
    }
    if (originalFileFlag === undefined) {
      delete process.env.OPENCLAW_BOTS_TRACE_SHADOW_FILE;
    } else {
      process.env.OPENCLAW_BOTS_TRACE_SHADOW_FILE = originalFileFlag;
    }
    if (originalPath === undefined) {
      delete process.env.OPENCLAW_BOTS_TRACE_SHADOW_PATH;
    } else {
      process.env.OPENCLAW_BOTS_TRACE_SHADOW_PATH = originalPath;
    }
    if (originalStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = originalStateDir;
    }
    if (originalRuntimeEventIdsV2 === undefined) {
      delete process.env.OPENCLAW_RUNTIME_EVENT_IDS_V2;
    } else {
      process.env.OPENCLAW_RUNTIME_EVENT_IDS_V2 = originalRuntimeEventIdsV2;
    }
    if (originalCanonicalBridge === undefined) {
      delete process.env.OPENCLAW_BOTS_CANONICAL_EVENT_BRIDGE;
    } else {
      process.env.OPENCLAW_BOTS_CANONICAL_EVENT_BRIDGE = originalCanonicalBridge;
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it("maps a runtime diagnostic event to Bots trace-event.v1 shape in shadow mode", () => {
    process.env.OPENCLAW_BOTS_TRACE_SHADOW = "1";
    vi.spyOn(Date, "now").mockReturnValue(123456);

    emitDiagnosticEvent({
      type: "run.attempt",
      runId: "run-1",
      sessionId: "session-1",
      sessionKey: "agent:main:main",
      attempt: 2,
    });

    expect(getBotsTraceShadowEventsForTest()).toEqual([
      {
        appendOnlyIndex: 0,
        eventId: "diagnostic:1",
        system: "B",
        runId: "run-1",
        threadId: "agent:main:main",
        taskId: "run-1",
        stepId: "run.attempt",
        attemptId: "2",
        correlationId: "run-1",
        eventType: "run.attempt",
        stateFrom: "unknown",
        stateTo: "attempting",
        reasonCode: "run.attempt",
        timestampMs: 123456,
        evidenceRefs: [],
      },
    ]);
  });

  it("does not emit shadow trace records without the feature flag", () => {
    emitDiagnosticEvent({
      type: "run.attempt",
      runId: "run-1",
      sessionId: "session-1",
      sessionKey: "agent:main:main",
      attempt: 2,
    });

    expect(getBotsTraceShadowEventsForTest()).toEqual([]);
  });

  it("adds explicit runtime identity v2 fields without forging unknown IDs", () => {
    process.env.OPENCLAW_BOTS_TRACE_SHADOW = "1";
    process.env.OPENCLAW_RUNTIME_EVENT_IDS_V2 = "1";
    vi.spyOn(Date, "now").mockReturnValue(123654);

    emitDiagnosticEvent({
      type: "session.state",
      sessionId: "session-v2",
      sessionKey: "agent:main:subagent:v2",
      parentSessionKey: "agent:main:parent",
      logicalRunId: "logical-run-v2",
      attemptId: "attempt-2",
      state: "processing",
      reason: "attempt_completed_compaction_retry",
      terminal: false,
    });

    expect(getBotsTraceShadowEventsForTest()).toEqual([
      expect.objectContaining({
        eventType: "session.state",
        runId: "session-v2",
        threadId: "agent:main:subagent:v2",
        attemptId: "attempt-2",
        logicalRunId: "logical-run-v2",
        sessionId: "session-v2",
        sessionKey: "agent:main:subagent:v2",
        parentSessionKey: "agent:main:parent",
        terminal: false,
      }),
    ]);

    emitDiagnosticEvent({
      type: "session.state",
      sessionId: "session-v2-unknowns",
      sessionKey: "agent:main:subagent:v2-unknowns",
      state: "processing",
      reason: "run_started",
    });

    const unknownRow = getBotsTraceShadowEventsForTest()[1];
    expect(unknownRow).not.toHaveProperty("logicalRunId");
    expect(unknownRow).not.toHaveProperty("parentSessionKey");
    expect(unknownRow).not.toHaveProperty("terminal");
  });

  it("ingests canonical OpenClaw runtime events without diagnostic-shaped fields", () => {
    process.env.OPENCLAW_BOTS_TRACE_SHADOW = "1";
    process.env.OPENCLAW_BOTS_CANONICAL_EVENT_BRIDGE = "1";

    recordBotsTraceShadowForOpenClawRuntimeEvent({
      eventId: "ocplus:event:1",
      eventType: "runtime.session_state",
      timestampMs: 777000,
      run: {
        runId: "run-canonical",
        logicalRunId: "logical-canonical",
        attemptId: "attempt-canonical-2",
      },
      session: {
        sessionId: "session-canonical",
        sessionKey: "agent:main:subagent:canonical",
        parentSessionKey: "agent:main:parent",
      },
      state: {
        from: "processing",
        to: "processing",
        terminal: false,
      },
      taskId: "task-canonical",
      stepId: "session.state",
      reasonCode: "attempt_completed_compaction_retry",
      correlationId: "corr-canonical",
      evidenceRefs: ["artifact://canonical"],
    });

    expect(getBotsTraceShadowEventsForTest()).toEqual([
      {
        appendOnlyIndex: 0,
        eventId: "ocplus:event:1",
        system: "B",
        runId: "run-canonical",
        threadId: "agent:main:subagent:canonical",
        taskId: "task-canonical",
        stepId: "session.state",
        attemptId: "attempt-canonical-2",
        correlationId: "corr-canonical",
        eventType: "runtime.session_state",
        stateFrom: "processing",
        stateTo: "processing",
        reasonCode: "attempt_completed_compaction_retry",
        timestampMs: 777000,
        evidenceRefs: ["artifact://canonical"],
        logicalRunId: "logical-canonical",
        sessionId: "session-canonical",
        sessionKey: "agent:main:subagent:canonical",
        parentSessionKey: "agent:main:parent",
        terminal: false,
      },
    ]);
  });

  it("maps subagent terminal diagnostics to parent-threaded Bots trace events", () => {
    process.env.OPENCLAW_BOTS_TRACE_SHADOW = "1";
    vi.spyOn(Date, "now").mockReturnValue(123789);

    emitDiagnosticEvent({
      type: "subagent.terminal",
      parentRunId: "agent:parent:topic:1",
      subagentRunId: "child-run-1",
      requesterSessionKey: "agent:parent:topic:1",
      childSessionKey: "agent:child:subagent:1",
      terminalStatus: "completed",
      endedReason: "subagent-complete",
      endedAt: 123700,
      outputSummary: "done",
      artifactRefs: ["artifact://child-run-1/result"],
      completionSignalStatus: "persisted",
      completionSignalPath: "runtime-event",
      idempotencyKey: "subagent-terminal:agent:parent:topic:1:child-run-1",
    });

    expect(getBotsTraceShadowEventsForTest()).toEqual([
      expect.objectContaining({
        appendOnlyIndex: 0,
        eventId: "diagnostic:1",
        system: "B",
        runId: "child-run-1",
        threadId: "agent:parent:topic:1",
        taskId: "agent:parent:topic:1",
        stepId: "subagent.terminal",
        correlationId: "subagent-terminal:agent:parent:topic:1:child-run-1",
        eventType: "subagent.terminal",
        stateFrom: "running",
        stateTo: "completed",
        reasonCode: "subagent-complete",
        timestampMs: 123789,
        evidenceRefs: ["artifact://child-run-1/result", "runtime-event"],
      }),
    ]);
  });

  it("deduplicates subagent terminal trace records by idempotency key", () => {
    process.env.OPENCLAW_BOTS_TRACE_SHADOW = "1";
    vi.spyOn(Date, "now").mockReturnValue(223789);

    const terminalEvent = {
      type: "subagent.terminal" as const,
      parentRunId: "agent:parent:topic:1",
      subagentRunId: "child-run-1",
      requesterSessionKey: "agent:parent:topic:1",
      childSessionKey: "agent:child:subagent:1",
      terminalStatus: "completed" as const,
      endedReason: "subagent-complete" as const,
      endedAt: 223700,
      outputSummary: "done",
      completionSignalStatus: "delivered",
      completionSignalPath: "runtime-event" as const,
      idempotencyKey: "subagent-terminal:agent:parent:topic:1:child-run-1",
    };

    emitDiagnosticEvent(terminalEvent);
    emitDiagnosticEvent(terminalEvent);

    expect(getBotsTraceShadowEventsForTest()).toEqual([
      expect.objectContaining({
        eventId: "diagnostic:1",
        correlationId: "subagent-terminal:agent:parent:topic:1:child-run-1",
        eventType: "subagent.terminal",
      }),
    ]);
  });

  it("shadow-writes trace-event.v1 JSONL rows when file output is enabled", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-bots-trace-shadow-"));
    tempDirs.push(stateDir);
    process.env.OPENCLAW_STATE_DIR = stateDir;
    process.env.OPENCLAW_BOTS_TRACE_SHADOW = "1";
    process.env.OPENCLAW_BOTS_TRACE_SHADOW_FILE = "1";
    vi.spyOn(Date, "now").mockReturnValue(456000);

    emitDiagnosticEvent({
      type: "run.attempt",
      runId: "run-file-1",
      sessionId: "session-file-1",
      sessionKey: "agent:main:file",
      attempt: 1,
    });

    const rows = fs
      .readFileSync(resolveBotsTraceShadowPath(), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows).toEqual([
      {
        appendOnlyIndex: 0,
        eventId: "diagnostic:1",
        system: "B",
        runId: "run-file-1",
        threadId: "agent:main:file",
        taskId: "run-file-1",
        stepId: "run.attempt",
        attemptId: "1",
        correlationId: "run-file-1",
        eventType: "run.attempt",
        stateFrom: "unknown",
        stateTo: "attempting",
        reasonCode: "run.attempt",
        timestampMs: 456000,
        evidenceRefs: [],
      },
    ]);
  });

  it("deduplicates subagent terminal JSONL rows after reading an existing file", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-bots-trace-shadow-"));
    tempDirs.push(stateDir);
    process.env.OPENCLAW_STATE_DIR = stateDir;
    process.env.OPENCLAW_BOTS_TRACE_SHADOW = "1";
    process.env.OPENCLAW_BOTS_TRACE_SHADOW_FILE = "1";
    vi.spyOn(Date, "now").mockReturnValue(556000);

    const terminalEvent = {
      type: "subagent.terminal" as const,
      parentRunId: "agent:parent:file",
      subagentRunId: "child-file-1",
      requesterSessionKey: "agent:parent:file",
      childSessionKey: "agent:child:file",
      terminalStatus: "completed" as const,
      endedReason: "subagent-complete" as const,
      endedAt: 555900,
      outputSummary: "done",
      idempotencyKey: "subagent-terminal:agent:parent:file:child-file-1",
    };

    emitDiagnosticEvent(terminalEvent);
    resetBotsTraceShadowForTest();
    emitDiagnosticEvent(terminalEvent);

    const rows = fs
      .readFileSync(resolveBotsTraceShadowPath(), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      appendOnlyIndex: 0,
      correlationId: "subagent-terminal:agent:parent:file:child-file-1",
      eventType: "subagent.terminal",
    });
  });
});
