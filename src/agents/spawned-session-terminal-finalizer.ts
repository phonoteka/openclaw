import type { SessionEntry } from "../config/sessions.js";
import { emitDiagnosticEvent } from "../infra/diagnostic-events.js";
import {
  readParentInboxTerminalPayloadByIdempotencyKey,
  shadowWriteParentInboxTerminalPayload,
  type ParentInboxTerminalPayload,
} from "./subagent-parent-inbox-shadow.js";

export const SPAWNED_SESSION_TERMINAL_FINALIZER_ENV = "OPENCLAW_SPAWNED_SESSION_TERMINAL_FINALIZER";

type SpawnedSessionLifecycleEvent = {
  ts: number;
  data?: {
    phase?: unknown;
    startedAt?: unknown;
    endedAt?: unknown;
    aborted?: unknown;
    stopReason?: unknown;
    error?: unknown;
  };
};

export type SpawnedSessionTerminalFinalizeStatus =
  | "disabled"
  | "not_spawned"
  | "not_terminal"
  | "duplicate"
  | "emitted";

function isSpawnedSessionTerminalFinalizerEnabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env[SPAWNED_SESSION_TERMINAL_FINALIZER_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function resolveLifecyclePhase(event: SpawnedSessionLifecycleEvent): "end" | "error" | null {
  const phase = typeof event.data?.phase === "string" ? event.data.phase : "";
  return phase === "end" || phase === "error" ? phase : null;
}

function resolveEndedAt(event: SpawnedSessionLifecycleEvent): number {
  const endedAt = event.data?.endedAt;
  return typeof endedAt === "number" && Number.isFinite(endedAt) && endedAt > 0
    ? endedAt
    : event.ts;
}

function resolveTerminalKind(event: SpawnedSessionLifecycleEvent): {
  terminalStatus: ParentInboxTerminalPayload["terminalStatus"];
  endedReason: ParentInboxTerminalPayload["endedReason"];
} {
  const phase = resolveLifecyclePhase(event);
  if (phase === "error") {
    return { terminalStatus: "failed", endedReason: "subagent-error" };
  }
  if (event.data?.stopReason === "aborted") {
    return { terminalStatus: "killed", endedReason: "subagent-killed" };
  }
  if (event.data?.aborted === true) {
    return { terminalStatus: "timeout", endedReason: "subagent-timeout" };
  }
  return { terminalStatus: "completed", endedReason: "subagent-complete" };
}

function normalizeSpawnedBy(entry: Partial<SessionEntry> | undefined): string | undefined {
  const spawnedBy = typeof entry?.spawnedBy === "string" ? entry.spawnedBy.trim() : "";
  return spawnedBy || undefined;
}

export function buildSpawnedSessionTerminalPayload(params: {
  sessionKey: string;
  runId: string;
  entry: Partial<SessionEntry>;
  event: SpawnedSessionLifecycleEvent;
}): ParentInboxTerminalPayload | null {
  const phase = resolveLifecyclePhase(params.event);
  const requesterSessionKey = normalizeSpawnedBy(params.entry);
  const childSessionKey = params.sessionKey.trim();
  const runId = params.runId.trim();
  if (!phase || !requesterSessionKey || !childSessionKey || !runId) {
    return null;
  }
  const terminal = resolveTerminalKind(params.event);
  const endedAt = resolveEndedAt(params.event);
  const idempotencyKey = `subagent-terminal:${requesterSessionKey}:${childSessionKey}:${runId}`;
  return {
    parentRunId: requesterSessionKey,
    subagentRunId: runId,
    terminalStatus: terminal.terminalStatus,
    endedReason: terminal.endedReason,
    endedAt: new Date(endedAt).toISOString(),
    outputSummary: "",
    lifecycleDiagnostics: {
      childSessionKey,
      requesterSessionKey,
      source: "spawned-session-finalizer",
      label: params.entry.label,
      displayName: params.entry.displayName,
    },
    idempotencyKey,
  };
}

export async function maybeFinalizeSpawnedSessionTerminal(params: {
  env?: NodeJS.ProcessEnv;
  sessionKey: string;
  runId: string;
  entry?: Partial<SessionEntry> | null;
  event: SpawnedSessionLifecycleEvent;
}): Promise<{ status: SpawnedSessionTerminalFinalizeStatus }> {
  const env = params.env ?? process.env;
  if (!isSpawnedSessionTerminalFinalizerEnabled(env)) {
    return { status: "disabled" };
  }
  if (!normalizeSpawnedBy(params.entry ?? undefined)) {
    return { status: "not_spawned" };
  }
  if (!resolveLifecyclePhase(params.event)) {
    return { status: "not_terminal" };
  }

  const payload = buildSpawnedSessionTerminalPayload({
    sessionKey: params.sessionKey,
    runId: params.runId,
    entry: params.entry ?? {},
    event: params.event,
  });
  if (!payload) {
    return { status: "not_terminal" };
  }

  const existing = await readParentInboxTerminalPayloadByIdempotencyKey(payload.idempotencyKey, {
    env,
  });
  if (existing) {
    return { status: "duplicate" };
  }

  await shadowWriteParentInboxTerminalPayload(payload, { env });
  emitDiagnosticEvent({
    type: "subagent.terminal",
    parentRunId: payload.parentRunId,
    subagentRunId: payload.subagentRunId,
    requesterSessionKey: payload.parentRunId,
    childSessionKey: params.sessionKey,
    terminalStatus: payload.terminalStatus,
    endedReason: payload.endedReason,
    endedAt: Date.parse(payload.endedAt),
    outputSummary: payload.outputSummary,
    artifactRefs: Array.isArray(payload.artifactRefs)
      ? payload.artifactRefs.filter((value): value is string => typeof value === "string")
      : undefined,
    idempotencyKey: payload.idempotencyKey,
  });
  return { status: "emitted" };
}
