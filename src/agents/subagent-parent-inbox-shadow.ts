import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export const PARENT_INBOX_SHADOW_ENV = "OPENCLAW_PARENT_INBOX_SHADOW";
export const PARENT_INBOX_AUTHORITATIVE_ENV = "OPENCLAW_PARENT_INBOX_AUTHORITATIVE";

type ParentInboxTerminalStatus =
  | "completed"
  | "failed"
  | "killed"
  | "timeout"
  | "wait-retry-exhausted";

export type ParentInboxTerminalPayload = {
  parentRunId: string;
  subagentRunId: string;
  terminalStatus: ParentInboxTerminalStatus;
  endedReason:
    | "subagent-complete"
    | "subagent-error"
    | "subagent-killed"
    | "subagent-timeout"
    | "subagent-wait-retry-exhausted";
  endedAt: string;
  outputSummary: string;
  artifactRefs?: unknown[];
  lifecycleDiagnostics?: Record<string, unknown>;
  idempotencyKey: string;
};

export type ParentInboxProjectionStore = {
  projectionName: "parent-inbox";
  projectionVersion: 1;
  lastAppliedEventId: string | null;
  lastAppliedEventTimestamp: string | null;
  updatedAt: string;
  rebuildable: true;
  items: Record<string, ParentInboxTerminalPayload>;
};

const MAX_OUTPUT_SUMMARY_CHARS = 8_000;

export function isParentInboxShadowEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[PARENT_INBOX_SHADOW_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function isParentInboxAuthoritativeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[PARENT_INBOX_AUTHORITATIVE_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function shouldWriteParentInboxProjection(env: NodeJS.ProcessEnv = process.env): boolean {
  return isParentInboxShadowEnabled(env) || isParentInboxAuthoritativeEnabled(env);
}

export function resolveParentInboxProjectionPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env), "projections", "parent-inbox.json");
}

function emptyProjectionStore(nowIso: string): ParentInboxProjectionStore {
  return {
    projectionName: "parent-inbox",
    projectionVersion: 1,
    lastAppliedEventId: null,
    lastAppliedEventTimestamp: null,
    updatedAt: nowIso,
    rebuildable: true,
    items: {},
  };
}

async function readProjectionStore(
  projectionPath: string,
  nowIso: string,
): Promise<ParentInboxProjectionStore> {
  try {
    const raw = await fs.readFile(projectionPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<ParentInboxProjectionStore>;
    if (
      parsed.projectionName !== "parent-inbox" ||
      parsed.projectionVersion !== 1 ||
      !parsed.items ||
      typeof parsed.items !== "object" ||
      Array.isArray(parsed.items)
    ) {
      return emptyProjectionStore(nowIso);
    }
    return {
      projectionName: "parent-inbox",
      projectionVersion: 1,
      lastAppliedEventId:
        typeof parsed.lastAppliedEventId === "string" ? parsed.lastAppliedEventId : null,
      lastAppliedEventTimestamp:
        typeof parsed.lastAppliedEventTimestamp === "string"
          ? parsed.lastAppliedEventTimestamp
          : null,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : nowIso,
      rebuildable: true,
      items: parsed.items,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return emptyProjectionStore(nowIso);
    }
    throw err;
  }
}

function normalizeTerminalStatus(entry: SubagentRunRecord): ParentInboxTerminalStatus {
  if (entry.endedReason === "subagent-killed") {
    return "killed";
  }
  if (entry.endedReason === "subagent-timeout" || entry.outcome?.status === "timeout") {
    return "timeout";
  }
  if (entry.endedReason === "subagent-wait-retry-exhausted") {
    return "wait-retry-exhausted";
  }
  if (entry.outcome?.status === "ok") {
    return "completed";
  }
  return "failed";
}

function normalizeEndedReason(entry: SubagentRunRecord): ParentInboxTerminalPayload["endedReason"] {
  switch (entry.endedReason) {
    case "subagent-complete":
    case "subagent-error":
    case "subagent-killed":
    case "subagent-timeout":
    case "subagent-wait-retry-exhausted":
      return entry.endedReason;
    default:
      return entry.outcome?.status === "ok" ? "subagent-complete" : "subagent-error";
  }
}

function normalizeOutputSummary(entry: SubagentRunRecord): string {
  const summary = entry.frozenResultText ?? entry.fallbackFrozenResultText ?? "";
  return summary.slice(0, MAX_OUTPUT_SUMMARY_CHARS);
}

export function buildParentInboxTerminalPayload(
  entry: SubagentRunRecord,
): ParentInboxTerminalPayload {
  const endedAt = typeof entry.endedAt === "number" ? entry.endedAt : Date.now();
  const idempotencyKey = `subagent-terminal:${entry.requesterSessionKey}:${entry.runId}`;
  return {
    parentRunId: entry.requesterSessionKey,
    subagentRunId: entry.runId,
    terminalStatus: normalizeTerminalStatus(entry),
    endedReason: normalizeEndedReason(entry),
    endedAt: new Date(endedAt).toISOString(),
    outputSummary: normalizeOutputSummary(entry),
    lifecycleDiagnostics: {
      childSessionKey: entry.childSessionKey,
      requesterSessionKey: entry.requesterSessionKey,
      completionSignalStatus: entry.completionSignalStatus,
      completionSignalPath: entry.completionSignalPath,
      announceQueueStatus: entry.announceQueueStatus,
      cleanup: entry.cleanup,
    },
    idempotencyKey,
  };
}

export async function shadowWriteParentInboxTerminalEvent(
  entry: SubagentRunRecord,
  options?: {
    env?: NodeJS.ProcessEnv;
    now?: Date;
  },
): Promise<{ projectionPath: string; idempotencyKey: string }> {
  const env = options?.env ?? process.env;
  const projectionPath = resolveParentInboxProjectionPath(env);
  const nowIso = (options?.now ?? new Date()).toISOString();
  const payload = buildParentInboxTerminalPayload(entry);
  const store = await readProjectionStore(projectionPath, nowIso);
  store.items[payload.idempotencyKey] = payload;
  store.lastAppliedEventId = payload.idempotencyKey;
  store.lastAppliedEventTimestamp = payload.endedAt;
  store.updatedAt = nowIso;

  await fs.mkdir(path.dirname(projectionPath), { recursive: true });
  const tmpPath = `${projectionPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  await fs.rename(tmpPath, projectionPath);

  return { projectionPath, idempotencyKey: payload.idempotencyKey };
}

export async function shadowWriteParentInboxTerminalPayload(
  payload: ParentInboxTerminalPayload,
  options?: {
    env?: NodeJS.ProcessEnv;
    now?: Date;
  },
): Promise<{ projectionPath: string; idempotencyKey: string; duplicate: boolean }> {
  const env = options?.env ?? process.env;
  const projectionPath = resolveParentInboxProjectionPath(env);
  const nowIso = (options?.now ?? new Date()).toISOString();
  const store = await readProjectionStore(projectionPath, nowIso);
  const duplicate = Object.prototype.hasOwnProperty.call(store.items, payload.idempotencyKey);
  store.items[payload.idempotencyKey] = payload;
  store.lastAppliedEventId = payload.idempotencyKey;
  store.lastAppliedEventTimestamp = payload.endedAt;
  store.updatedAt = nowIso;

  await fs.mkdir(path.dirname(projectionPath), { recursive: true });
  const tmpPath = `${projectionPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  await fs.rename(tmpPath, projectionPath);

  return { projectionPath, idempotencyKey: payload.idempotencyKey, duplicate };
}

export async function readParentInboxTerminalPayloadByIdempotencyKey(
  idempotencyKey: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    now?: Date;
  },
): Promise<ParentInboxTerminalPayload | null> {
  const env = options?.env ?? process.env;
  const projectionPath = resolveParentInboxProjectionPath(env);
  const nowIso = (options?.now ?? new Date()).toISOString();
  const store = await readProjectionStore(projectionPath, nowIso);
  return store.items[idempotencyKey] ?? null;
}

export async function readParentInboxTerminalPayloadForRun(
  entry: SubagentRunRecord,
  options?: {
    env?: NodeJS.ProcessEnv;
    now?: Date;
  },
): Promise<ParentInboxTerminalPayload | null> {
  const env = options?.env ?? process.env;
  const projectionPath = resolveParentInboxProjectionPath(env);
  const nowIso = (options?.now ?? new Date()).toISOString();
  const store = await readProjectionStore(projectionPath, nowIso);
  const idempotencyKey = `subagent-terminal:${entry.requesterSessionKey}:${entry.runId}`;
  return store.items[idempotencyKey] ?? null;
}
