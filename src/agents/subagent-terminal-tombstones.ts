import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import {
  readParentInboxTerminalPayloadByIdempotencyKey,
  shadowWriteParentInboxTerminalPayload,
  type ParentInboxTerminalPayload,
} from "./subagent-parent-inbox-shadow.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export const SUBAGENT_TERMINAL_TOMBSTONES_ENV = "OPENCLAW_SUBAGENT_TERMINAL_TOMBSTONES";
export const SUBAGENT_TERMINAL_TOMBSTONES_MAX_ENV = "OPENCLAW_SUBAGENT_TERMINAL_TOMBSTONES_MAX";

type TombstoneTerminalStatus =
  | "completed"
  | "failed"
  | "killed"
  | "timeout"
  | "wait-retry-exhausted";

type TombstoneDeliveryStatus =
  | "pending"
  | "persisted"
  | "queued"
  | "steered"
  | "delivered"
  | "failed"
  | "unknown";

export type SubagentTerminalTombstone = {
  idempotencyKey: string;
  childRunId: string;
  logicalRunId: string;
  parentSessionKey: string;
  childSessionKey: string;
  terminalStatus: TombstoneTerminalStatus;
  endedReason: string;
  endedAt: string;
  deliveryStatus: TombstoneDeliveryStatus;
  recoveryStatus: "not-needed" | "recovered" | "pending" | "failed";
  cleanup: "delete" | "keep";
  cleanupCompletedAt: string;
  lastAppliedEventId: string;
  bounded: true;
};

type SubagentTerminalTombstoneStore = {
  projectionName: "subagent-terminal-tombstones";
  projectionVersion: 1;
  maxItems: number;
  lastAppliedEventId: string | null;
  lastAppliedEventTimestamp: string | null;
  updatedAt: string;
  bounded: true;
  items: Record<string, SubagentTerminalTombstone>;
};

const DEFAULT_MAX_TOMBSTONES = 512;

export function isSubagentTerminalTombstonesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[SUBAGENT_TERMINAL_TOMBSTONES_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function resolveMaxTombstones(env: NodeJS.ProcessEnv): number {
  const raw = env[SUBAGENT_TERMINAL_TOMBSTONES_MAX_ENV]?.trim();
  if (!raw) {
    return DEFAULT_MAX_TOMBSTONES;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_MAX_TOMBSTONES;
  }
  return Math.min(parsed, 10_000);
}

export function resolveSubagentTerminalTombstonePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env), "projections", "subagent-terminal-tombstones.json");
}

function emptyStore(nowIso: string, maxItems: number): SubagentTerminalTombstoneStore {
  return {
    projectionName: "subagent-terminal-tombstones",
    projectionVersion: 1,
    maxItems,
    lastAppliedEventId: null,
    lastAppliedEventTimestamp: null,
    updatedAt: nowIso,
    bounded: true,
    items: {},
  };
}

async function readStore(
  projectionPath: string,
  nowIso: string,
  maxItems: number,
): Promise<SubagentTerminalTombstoneStore> {
  try {
    const raw = await fs.readFile(projectionPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<SubagentTerminalTombstoneStore>;
    if (
      parsed.projectionName !== "subagent-terminal-tombstones" ||
      parsed.projectionVersion !== 1 ||
      !parsed.items ||
      typeof parsed.items !== "object" ||
      Array.isArray(parsed.items)
    ) {
      return emptyStore(nowIso, maxItems);
    }
    return {
      projectionName: "subagent-terminal-tombstones",
      projectionVersion: 1,
      maxItems,
      lastAppliedEventId:
        typeof parsed.lastAppliedEventId === "string" ? parsed.lastAppliedEventId : null,
      lastAppliedEventTimestamp:
        typeof parsed.lastAppliedEventTimestamp === "string"
          ? parsed.lastAppliedEventTimestamp
          : null,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : nowIso,
      bounded: true,
      items: parsed.items,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return emptyStore(nowIso, maxItems);
    }
    throw err;
  }
}

function normalizeTerminalStatus(entry: SubagentRunRecord): TombstoneTerminalStatus {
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

function normalizeDeliveryStatus(entry: SubagentRunRecord): TombstoneDeliveryStatus {
  if (entry.completionSignalStatus) {
    return entry.completionSignalStatus;
  }
  if (typeof entry.completionAnnouncedAt === "number") {
    return "delivered";
  }
  return "unknown";
}

function normalizeEndedReason(entry: SubagentRunRecord): string {
  return (
    entry.endedReason ?? (entry.outcome?.status === "ok" ? "subagent-complete" : "subagent-error")
  );
}

function pruneBoundedItems(store: SubagentTerminalTombstoneStore): void {
  const entries = Object.entries(store.items);
  if (entries.length <= store.maxItems) {
    return;
  }
  entries
    .toSorted(([, left], [, right]) => {
      const leftTime = Date.parse(left.cleanupCompletedAt || left.endedAt);
      const rightTime = Date.parse(right.cleanupCompletedAt || right.endedAt);
      return leftTime - rightTime;
    })
    .slice(0, Math.max(0, entries.length - store.maxItems))
    .forEach(([key]) => {
      delete store.items[key];
    });
}

function buildTombstone(
  entry: SubagentRunRecord,
  options: {
    cleanup: "delete" | "keep";
    cleanupCompletedAt: number;
    lastAppliedEventId?: string;
    recoveryStatus?: SubagentTerminalTombstone["recoveryStatus"];
  },
): SubagentTerminalTombstone {
  const endedAt = typeof entry.endedAt === "number" ? entry.endedAt : options.cleanupCompletedAt;
  const lastAppliedEventId =
    options.lastAppliedEventId ?? `subagent-terminal:${entry.requesterSessionKey}:${entry.runId}`;
  return {
    idempotencyKey: `subagent-terminal-tombstone:${entry.requesterSessionKey}:${entry.runId}`,
    childRunId: entry.runId,
    logicalRunId: entry.runId,
    parentSessionKey: entry.requesterSessionKey,
    childSessionKey: entry.childSessionKey,
    terminalStatus: normalizeTerminalStatus(entry),
    endedReason: normalizeEndedReason(entry),
    endedAt: new Date(endedAt).toISOString(),
    deliveryStatus: normalizeDeliveryStatus(entry),
    recoveryStatus: options.recoveryStatus ?? "pending",
    cleanup: options.cleanup,
    cleanupCompletedAt: new Date(options.cleanupCompletedAt).toISOString(),
    lastAppliedEventId,
    bounded: true,
  };
}

function normalizeParentInboxEndedReason(
  reason: string,
  status: TombstoneTerminalStatus,
): ParentInboxTerminalPayload["endedReason"] {
  switch (reason) {
    case "subagent-complete":
    case "subagent-error":
    case "subagent-killed":
    case "subagent-timeout":
    case "subagent-wait-retry-exhausted":
      return reason;
    default:
      return status === "completed" ? "subagent-complete" : "subagent-error";
  }
}

function buildParentInboxPayloadFromTombstone(
  tombstone: SubagentTerminalTombstone,
): ParentInboxTerminalPayload {
  return {
    parentRunId: tombstone.parentSessionKey,
    subagentRunId: tombstone.logicalRunId || tombstone.childRunId,
    terminalStatus: tombstone.terminalStatus,
    endedReason: normalizeParentInboxEndedReason(tombstone.endedReason, tombstone.terminalStatus),
    endedAt: tombstone.endedAt,
    outputSummary: "",
    lifecycleDiagnostics: {
      childSessionKey: tombstone.childSessionKey,
      requesterSessionKey: tombstone.parentSessionKey,
      deliveryStatus: tombstone.deliveryStatus,
      recoveryStatus: tombstone.recoveryStatus,
      cleanup: tombstone.cleanup,
      cleanupCompletedAt: tombstone.cleanupCompletedAt,
      source: "subagent-terminal-tombstone",
    },
    idempotencyKey: tombstone.lastAppliedEventId,
  };
}

export async function persistSubagentTerminalTombstone(
  entry: SubagentRunRecord,
  options: {
    cleanup: "delete" | "keep";
    cleanupCompletedAt: number;
    lastAppliedEventId?: string;
    recoveryStatus?: SubagentTerminalTombstone["recoveryStatus"];
    env?: NodeJS.ProcessEnv;
  },
): Promise<{
  enabled: boolean;
  projectionPath: string;
  idempotencyKey: string;
  duplicate: boolean;
}> {
  const env = options.env ?? process.env;
  const projectionPath = resolveSubagentTerminalTombstonePath(env);
  const tombstone = buildTombstone(entry, options);
  if (!isSubagentTerminalTombstonesEnabled(env)) {
    return {
      enabled: false,
      projectionPath,
      idempotencyKey: tombstone.idempotencyKey,
      duplicate: false,
    };
  }

  const nowIso = new Date(options.cleanupCompletedAt).toISOString();
  const maxItems = resolveMaxTombstones(env);
  const store = await readStore(projectionPath, nowIso, maxItems);
  const duplicate = Object.prototype.hasOwnProperty.call(store.items, tombstone.idempotencyKey);
  store.items[tombstone.idempotencyKey] = tombstone;
  store.lastAppliedEventId = tombstone.lastAppliedEventId;
  store.lastAppliedEventTimestamp = tombstone.cleanupCompletedAt;
  store.updatedAt = nowIso;
  store.maxItems = maxItems;
  pruneBoundedItems(store);

  await fs.mkdir(path.dirname(projectionPath), { recursive: true });
  const tmpPath = `${projectionPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  await fs.rename(tmpPath, projectionPath);

  return {
    enabled: true,
    projectionPath,
    idempotencyKey: tombstone.idempotencyKey,
    duplicate,
  };
}

export async function readSubagentTerminalTombstoneByRunId(
  runId: string,
  options?: {
    env?: NodeJS.ProcessEnv;
  },
): Promise<SubagentTerminalTombstone | null> {
  const env = options?.env ?? process.env;
  const projectionPath = resolveSubagentTerminalTombstonePath(env);
  const nowIso = new Date().toISOString();
  const store = await readStore(projectionPath, nowIso, resolveMaxTombstones(env));
  return (
    Object.values(store.items).find(
      (item) => item.childRunId === runId || item.logicalRunId === runId,
    ) ?? null
  );
}

export async function recoverParentInboxTerminalPayloadFromTombstoneByRunId(
  runId: string,
  options?: {
    env?: NodeJS.ProcessEnv;
  },
): Promise<{
  status: "disabled" | "missing_tombstone" | "duplicate" | "recovered";
  idempotencyKey?: string;
  projectionPath?: string;
}> {
  const env = options?.env ?? process.env;
  if (!isSubagentTerminalTombstonesEnabled(env)) {
    return { status: "disabled" };
  }
  const tombstone = await readSubagentTerminalTombstoneByRunId(runId, { env });
  if (!tombstone) {
    return { status: "missing_tombstone" };
  }

  const payload = buildParentInboxPayloadFromTombstone(tombstone);
  const existing = await readParentInboxTerminalPayloadByIdempotencyKey(payload.idempotencyKey, {
    env,
  });
  if (existing) {
    return {
      status: "duplicate",
      idempotencyKey: payload.idempotencyKey,
    };
  }

  const result = await shadowWriteParentInboxTerminalPayload(payload, { env });
  return {
    status: "recovered",
    idempotencyKey: result.idempotencyKey,
    projectionPath: result.projectionPath,
  };
}
