import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { onDiagnosticEvent, type DiagnosticEventPayload } from "./diagnostic-events.js";

export const BOTS_TRACE_SHADOW_ENV = "OPENCLAW_BOTS_TRACE_SHADOW";
export const BOTS_TRACE_SHADOW_FILE_ENV = "OPENCLAW_BOTS_TRACE_SHADOW_FILE";
export const BOTS_TRACE_SHADOW_PATH_ENV = "OPENCLAW_BOTS_TRACE_SHADOW_PATH";
export const RUNTIME_EVENT_IDS_V2_ENV = "OPENCLAW_RUNTIME_EVENT_IDS_V2";
export const BOTS_CANONICAL_EVENT_BRIDGE_ENV = "OPENCLAW_BOTS_CANONICAL_EVENT_BRIDGE";

export type OpenClawRuntimeEvent = {
  eventId: string;
  eventType: string;
  timestampMs: number;
  run?: {
    runId?: string;
    logicalRunId?: string;
    attemptId?: string;
  };
  session?: {
    sessionId?: string;
    sessionKey?: string;
    parentSessionKey?: string;
  };
  state?: {
    from?: string;
    to?: string;
    terminal?: boolean;
  };
  taskId?: string;
  stepId?: string;
  reasonCode?: string;
  correlationId?: string;
  evidenceRefs?: string[];
};

export type BotsTraceEvent = {
  appendOnlyIndex: number;
  eventId: string;
  system: "A" | "B";
  runId: string;
  threadId: string;
  taskId: string;
  stepId: string;
  attemptId?: string;
  correlationId: string;
  eventType: string;
  stateFrom: string;
  stateTo: string;
  reasonCode: string;
  timestampMs: number;
  evidenceRefs: string[];
  logicalRunId?: string;
  sessionId?: string;
  sessionKey?: string;
  parentSessionKey?: string;
  terminal?: boolean;
};

type BotsTraceShadowState = {
  events: BotsTraceEvent[];
  nextFileIndexes: Record<string, number>;
  terminalIdempotencyKeys: Record<string, Set<string>>;
  diagnosticUnsubscribe?: () => void;
};

type DiagnosticEventRecord = DiagnosticEventPayload & Record<string, unknown>;

function getBotsTraceShadowState(): BotsTraceShadowState {
  const globalStore = globalThis as typeof globalThis & {
    __openclawBotsTraceShadowState?: BotsTraceShadowState;
  };
  if (!globalStore.__openclawBotsTraceShadowState) {
    globalStore.__openclawBotsTraceShadowState = {
      events: [],
      nextFileIndexes: {},
      terminalIdempotencyKeys: {},
    };
  }
  return globalStore.__openclawBotsTraceShadowState;
}

export function isBotsTraceShadowEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[BOTS_TRACE_SHADOW_ENV] === "1";
}

export function shouldWriteBotsTraceShadowFile(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env[BOTS_TRACE_SHADOW_FILE_ENV] === "1" || Boolean(env[BOTS_TRACE_SHADOW_PATH_ENV]?.trim())
  );
}

export function isRuntimeEventIdsV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[RUNTIME_EVENT_IDS_V2_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function isBotsCanonicalEventBridgeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[BOTS_CANONICAL_EVENT_BRIDGE_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function resolveBotsTraceShadowPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env[BOTS_TRACE_SHADOW_PATH_ENV]?.trim();
  if (explicit) {
    return explicit;
  }
  return path.join(resolveStateDir(env), "bots-harness", "trace-events.v1.jsonl");
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function collectEvidenceRefs(event: DiagnosticEventRecord): string[] {
  const artifactRefs = Array.isArray(event.artifactRefs)
    ? event.artifactRefs.filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      )
    : [];
  return [
    ...artifactRefs,
    nonEmptyString(event.artifactPath),
    nonEmptyString(event.manifestPath),
    nonEmptyString(event.completionSignalPath),
  ].filter((value): value is string => value !== undefined);
}

function deriveRunId(event: DiagnosticEventRecord, eventId: string): string {
  if (event.type === "subagent.terminal") {
    return nonEmptyString(event.subagentRunId) ?? nonEmptyString(event.childRunId) ?? eventId;
  }
  return (
    nonEmptyString(event.runId) ??
    nonEmptyString(event.parentRunId) ??
    nonEmptyString(event.childRunId) ??
    nonEmptyString(event.sessionId) ??
    nonEmptyString(event.sessionKey) ??
    eventId
  );
}

function deriveStateTo(event: DiagnosticEventRecord): string {
  if (event.type === "run.attempt") {
    return "attempting";
  }
  if (event.type === "subagent.terminal") {
    return nonEmptyString(event.terminalStatus) ?? "terminal";
  }
  return (
    nonEmptyString(event.state) ??
    nonEmptyString(event.outcome) ??
    nonEmptyString(event.status) ??
    nonEmptyString(event.action) ??
    nonEmptyString(event.phase) ??
    "observed"
  );
}

function deriveAttemptId(
  event: DiagnosticEventRecord,
  seq: number,
  v2Enabled: boolean,
): string | undefined {
  const explicitAttemptId = nonEmptyString(event.attemptId);
  if (explicitAttemptId) {
    return explicitAttemptId;
  }
  const attempt = nonNegativeInteger(event.attempt);
  if (attempt !== undefined) {
    return String(attempt);
  }
  return v2Enabled ? undefined : String(seq);
}

function buildRuntimeEventIdsV2Fields(
  event: DiagnosticEventRecord,
): Partial<
  Pick<
    BotsTraceEvent,
    "logicalRunId" | "sessionId" | "sessionKey" | "parentSessionKey" | "terminal"
  >
> {
  const fields: Partial<
    Pick<
      BotsTraceEvent,
      "logicalRunId" | "sessionId" | "sessionKey" | "parentSessionKey" | "terminal"
    >
  > = {};
  const logicalRunId = nonEmptyString(event.logicalRunId);
  if (logicalRunId) {
    fields.logicalRunId = logicalRunId;
  }
  const sessionId = nonEmptyString(event.sessionId);
  if (sessionId) {
    fields.sessionId = sessionId;
  }
  const sessionKey = nonEmptyString(event.sessionKey);
  if (sessionKey) {
    fields.sessionKey = sessionKey;
  }
  const parentSessionKey = nonEmptyString(event.parentSessionKey);
  if (parentSessionKey) {
    fields.parentSessionKey = parentSessionKey;
  }
  if (typeof event.terminal === "boolean") {
    fields.terminal = event.terminal;
  }
  return fields;
}

export function mapDiagnosticEventToBotsTraceEvent(
  event: DiagnosticEventPayload,
  appendOnlyIndex = Math.max(0, event.seq - 1),
): BotsTraceEvent {
  const record = event as DiagnosticEventRecord;
  const eventId = `diagnostic:${event.seq}`;
  const runId = deriveRunId(record, eventId);
  const threadId =
    event.type === "subagent.terminal"
      ? (nonEmptyString(record.requesterSessionKey) ?? nonEmptyString(record.parentRunId) ?? runId)
      : (nonEmptyString(record.sessionKey) ?? nonEmptyString(record.sessionId) ?? runId);
  const v2Enabled = isRuntimeEventIdsV2Enabled();
  const attemptId = deriveAttemptId(record, event.seq, v2Enabled);

  return {
    appendOnlyIndex,
    eventId,
    system: "B",
    runId,
    threadId,
    taskId: nonEmptyString(record.taskId) ?? nonEmptyString(record.parentRunId) ?? runId,
    stepId: event.type,
    ...(attemptId ? { attemptId } : {}),
    correlationId:
      nonEmptyString(record.idempotencyKey) ?? nonEmptyString(record.runId) ?? threadId ?? eventId,
    eventType: event.type,
    stateFrom:
      event.type === "subagent.terminal"
        ? (nonEmptyString(record.prevState) ?? "running")
        : (nonEmptyString(record.prevState) ?? "unknown"),
    stateTo: deriveStateTo(record),
    reasonCode: nonEmptyString(record.endedReason) ?? nonEmptyString(record.reason) ?? event.type,
    timestampMs: Math.max(0, Math.trunc(event.ts)),
    evidenceRefs: collectEvidenceRefs(record),
    ...(v2Enabled ? buildRuntimeEventIdsV2Fields(record) : {}),
  };
}

export function mapOpenClawRuntimeEventToBotsTraceEvent(
  event: OpenClawRuntimeEvent,
  appendOnlyIndex = 0,
): BotsTraceEvent {
  const runId =
    nonEmptyString(event.run?.runId) ??
    nonEmptyString(event.run?.logicalRunId) ??
    nonEmptyString(event.session?.sessionId) ??
    nonEmptyString(event.session?.sessionKey) ??
    event.eventId;
  const threadId =
    nonEmptyString(event.session?.sessionKey) ??
    nonEmptyString(event.session?.sessionId) ??
    nonEmptyString(event.session?.parentSessionKey) ??
    runId;
  const traceEvent: BotsTraceEvent = {
    appendOnlyIndex,
    eventId: event.eventId,
    system: "B",
    runId,
    threadId,
    taskId: nonEmptyString(event.taskId) ?? runId,
    stepId: nonEmptyString(event.stepId) ?? event.eventType,
    ...(nonEmptyString(event.run?.attemptId) ? { attemptId: event.run?.attemptId } : {}),
    correlationId:
      nonEmptyString(event.correlationId) ?? nonEmptyString(event.run?.runId) ?? event.eventId,
    eventType: event.eventType,
    stateFrom: nonEmptyString(event.state?.from) ?? "unknown",
    stateTo: nonEmptyString(event.state?.to) ?? "observed",
    reasonCode: nonEmptyString(event.reasonCode) ?? event.eventType,
    timestampMs: Math.max(0, Math.trunc(event.timestampMs)),
    evidenceRefs: Array.isArray(event.evidenceRefs)
      ? event.evidenceRefs.filter((value): value is string => value.length > 0)
      : [],
  };
  const logicalRunId = nonEmptyString(event.run?.logicalRunId);
  if (logicalRunId) {
    traceEvent.logicalRunId = logicalRunId;
  }
  const sessionId = nonEmptyString(event.session?.sessionId);
  if (sessionId) {
    traceEvent.sessionId = sessionId;
  }
  const sessionKey = nonEmptyString(event.session?.sessionKey);
  if (sessionKey) {
    traceEvent.sessionKey = sessionKey;
  }
  const parentSessionKey = nonEmptyString(event.session?.parentSessionKey);
  if (parentSessionKey) {
    traceEvent.parentSessionKey = parentSessionKey;
  }
  if (typeof event.state?.terminal === "boolean") {
    traceEvent.terminal = event.state.terminal;
  }
  return traceEvent;
}

function readFileAppendState(tracePath: string): {
  nextAppendIndex: number;
  terminalIdempotencyKeys: Set<string>;
} {
  const terminalIdempotencyKeys = new Set<string>();
  let nextAppendIndex = 0;
  try {
    const raw = fs.readFileSync(tracePath, "utf8");
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]?.trim();
      if (!line) {
        continue;
      }
      const parsed = JSON.parse(line) as Partial<BotsTraceEvent>;
      const index = typeof parsed.appendOnlyIndex === "number" ? parsed.appendOnlyIndex : -1;
      nextAppendIndex = Math.max(nextAppendIndex, Math.trunc(index) + 1);
      if (parsed.eventType === "subagent.terminal" && typeof parsed.correlationId === "string") {
        terminalIdempotencyKeys.add(parsed.correlationId);
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(
        `[bots-trace-shadow] failed to read existing trace file ${tracePath}: ${String(err)}`,
      );
    }
  }
  return { nextAppendIndex, terminalIdempotencyKeys };
}

function resolveTerminalDedupeKey(event: BotsTraceEvent): string | undefined {
  return event.eventType === "subagent.terminal" && event.correlationId.length > 0
    ? event.correlationId
    : undefined;
}

function ensureTerminalIdempotencyKeys(
  state: BotsTraceShadowState,
  scope: string,
  tracePath?: string,
): Set<string> {
  let keys = state.terminalIdempotencyKeys[scope];
  if (keys) {
    return keys;
  }
  if (tracePath) {
    const fileState = readFileAppendState(tracePath);
    state.nextFileIndexes[tracePath] = fileState.nextAppendIndex;
    keys = fileState.terminalIdempotencyKeys;
  } else {
    keys = new Set<string>();
  }
  state.terminalIdempotencyKeys[scope] = keys;
  return keys;
}

function appendBotsTraceShadowFile(event: BotsTraceEvent, tracePath: string): void {
  fs.mkdirSync(path.dirname(tracePath), { recursive: true });
  fs.appendFileSync(tracePath, `${JSON.stringify(event)}\n`, "utf8");
}

function recordBotsTraceEventWithMapper(mapper: (appendOnlyIndex: number) => BotsTraceEvent): void {
  if (!isBotsTraceShadowEnabled()) {
    return;
  }
  const state = getBotsTraceShadowState();
  const tracePath = shouldWriteBotsTraceShadowFile() ? resolveBotsTraceShadowPath() : undefined;
  const scope = tracePath ?? "__memory__";
  const terminalIdempotencyKeys = ensureTerminalIdempotencyKeys(state, scope, tracePath);
  const appendOnlyIndex = tracePath
    ? (state.nextFileIndexes[tracePath] ?? readFileAppendState(tracePath).nextAppendIndex)
    : state.events.length;
  const traceEvent = mapper(appendOnlyIndex);
  const terminalDedupeKey = resolveTerminalDedupeKey(traceEvent);
  if (terminalDedupeKey && terminalIdempotencyKeys.has(terminalDedupeKey)) {
    return;
  }
  if (terminalDedupeKey) {
    terminalIdempotencyKeys.add(terminalDedupeKey);
  }
  state.events.push(traceEvent);
  if (tracePath) {
    try {
      appendBotsTraceShadowFile(traceEvent, tracePath);
      state.nextFileIndexes[tracePath] = appendOnlyIndex + 1;
    } catch (err) {
      console.error(`[bots-trace-shadow] failed to append trace file ${tracePath}: ${String(err)}`);
    }
  }
}

export function recordBotsTraceShadowForDiagnosticEvent(event: DiagnosticEventPayload): void {
  recordBotsTraceEventWithMapper((appendOnlyIndex) =>
    mapDiagnosticEventToBotsTraceEvent(event, appendOnlyIndex),
  );
}

export function installBotsTraceShadowDiagnosticListener(): () => void {
  const state = getBotsTraceShadowState();
  if (state.diagnosticUnsubscribe) {
    return state.diagnosticUnsubscribe;
  }
  const unsubscribe = onDiagnosticEvent(recordBotsTraceShadowForDiagnosticEvent);
  state.diagnosticUnsubscribe = () => {
    unsubscribe();
    const currentState = getBotsTraceShadowState();
    if (currentState.diagnosticUnsubscribe === state.diagnosticUnsubscribe) {
      currentState.diagnosticUnsubscribe = undefined;
    }
  };
  return state.diagnosticUnsubscribe;
}

export function recordBotsTraceShadowForOpenClawRuntimeEvent(event: OpenClawRuntimeEvent): void {
  if (!isBotsCanonicalEventBridgeEnabled()) {
    return;
  }
  recordBotsTraceEventWithMapper((appendOnlyIndex) =>
    mapOpenClawRuntimeEventToBotsTraceEvent(event, appendOnlyIndex),
  );
}

export function getBotsTraceShadowEventsForTest(): BotsTraceEvent[] {
  return getBotsTraceShadowState().events.map((event) => ({
    ...event,
    evidenceRefs: [...event.evidenceRefs],
  }));
}

export function resetBotsTraceShadowForTest(): void {
  const state = getBotsTraceShadowState();
  state.diagnosticUnsubscribe?.();
  state.events = [];
  state.nextFileIndexes = {};
  state.terminalIdempotencyKeys = {};
}
