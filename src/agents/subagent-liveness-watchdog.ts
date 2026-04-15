import path from "node:path";
import type { SessionEntry } from "../config/sessions.js";
import { loadJsonFile, saveJsonFile } from "../infra/json-file.js";
import { resolveSubagentRegistryPath } from "./subagent-registry.store.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export const SUBAGENT_LIVENESS_WATCHDOG_STATE_VERSION = 1 as const;
export const OPENCLAW_SUBAGENT_SUPERVISOR_ENV = "OPENCLAW_SUBAGENT_SUPERVISOR";

export const DEFAULT_SUBAGENT_LIVENESS_WATCHDOG_POLICY = {
  enabled: false,
  softTimeoutSeconds: 15 * 60,
  hardAbortGraceSeconds: 15 * 60,
  orphanTimeoutSeconds: 60 * 60,
  maxAbortCyclesPerRun: 2,
  controllerNudgeCooldownSeconds: 3 * 60 * 60,
  sessionFallbackMaxAgeSeconds: 6 * 60 * 60,
  controllerNotificationsEnabled: false,
} as const;

export type SubagentLivenessWatchdogPolicy = {
  enabled?: boolean;
  softTimeoutSeconds?: number;
  hardAbortGraceSeconds?: number;
  orphanTimeoutSeconds?: number;
  maxAbortCyclesPerRun?: number;
  controllerNudgeCooldownSeconds?: number;
  sessionFallbackMaxAgeSeconds?: number;
  controllerNotificationsEnabled?: boolean;
};

export type ResolvedSubagentLivenessWatchdogPolicy = Required<SubagentLivenessWatchdogPolicy>;

export type SubagentLivenessWatchdogRunAnnotation = {
  providerId?: string;
  subjectId?: string;
  label?: string;
  operationalState?: "active" | "terminal" | "paused" | "waiting_human";
  lock?: OpenClawSubagentSupervisorLockObservation;
  terminal?: OpenClawSubagentSupervisorTerminalObservation;
  sidecars?: OpenClawSubagentSupervisorSidecarObservation[];
  orphan?: boolean;
  requiresParentFollowup?: boolean;
  controllerSessionKey?: string;
  reason?: string;
  softPromptText?: string;
  controllerNudgeText?: string;
};

export type SubagentLivenessWatchdogRunState = {
  firstSeenAt?: number;
  softPromptedAt?: number;
  hardAbortedAt?: number;
  controllerNudgedAt?: number;
  orphanNotifiedAt?: number;
  abortCycles?: number;
  lastReason?: string;
  lastActionKind?: SubagentLivenessWatchdogActionKind;
};

export type SubagentLivenessWatchdogState = {
  version: typeof SUBAGENT_LIVENESS_WATCHDOG_STATE_VERSION;
  runs: Record<string, SubagentLivenessWatchdogRunState>;
  lastInspectAt?: number;
};

export type SubagentLivenessWatchdogActionKind =
  | "wait_child"
  | "soft_prompt_child"
  | "hard_abort_child"
  | "nudge_controller"
  | "reconcile_terminal"
  | "record_orphan"
  | "escalate_controller";

export type SubagentLivenessWatchdogReason =
  | "active_run_waiting"
  | "active_run_soft_timeout"
  | "active_run_hard_timeout"
  | "active_run_stale_lock"
  | "active_run_abort_cap_reached"
  | "active_run_orphan"
  | "terminal_observation_requires_reconcile"
  | "ended_run_needs_parent_followup";

export type SubagentLivenessWatchdogAction = {
  kind: SubagentLivenessWatchdogActionKind;
  reason: SubagentLivenessWatchdogReason;
  runId: string;
  childSessionKey: string;
  controllerSessionKey?: string;
  requesterSessionKey?: string;
  providerId?: string;
  subjectId?: string;
  label?: string;
  message?: string;
  ageMs: number;
};

export type OpenClawSubagentSupervisorInputs = {
  runs: SubagentRunRecord[];
  annotationsByRunId: Record<string, SubagentLivenessWatchdogRunAnnotation>;
};

export type OpenClawSubagentSupervisorLockObservation = {
  state: "none" | "held" | "stale";
  lockPath?: string;
  ageMs?: number | null;
  pid?: number | null;
  pidAlive?: boolean;
  staleReasons?: string[];
};

export type OpenClawSubagentSupervisorTerminalObservation = {
  source: "terminal-tombstone" | "parent-inbox" | "session-store" | "trace";
  status: "completed" | "failed" | "killed" | "timeout" | "unknown";
  observedAt?: number;
  idempotencyKey?: string;
};

export type OpenClawSubagentSupervisorSidecarObservation = {
  source: "cron" | "systemd" | "proof-loop-sidecar" | "external";
  status: "healthy" | "stale" | "missing" | "disabled";
  observedAt?: number;
  detail?: string;
};

export function resolveSubagentLivenessWatchdogPolicy(
  policy?: SubagentLivenessWatchdogPolicy,
): ResolvedSubagentLivenessWatchdogPolicy {
  return {
    enabled:
      policy?.enabled ??
      isOpenClawSubagentSupervisorEnabled() ??
      DEFAULT_SUBAGENT_LIVENESS_WATCHDOG_POLICY.enabled,
    softTimeoutSeconds: normalizeNonNegativeSeconds(
      policy?.softTimeoutSeconds,
      DEFAULT_SUBAGENT_LIVENESS_WATCHDOG_POLICY.softTimeoutSeconds,
    ),
    hardAbortGraceSeconds: normalizeNonNegativeSeconds(
      policy?.hardAbortGraceSeconds,
      DEFAULT_SUBAGENT_LIVENESS_WATCHDOG_POLICY.hardAbortGraceSeconds,
    ),
    orphanTimeoutSeconds: normalizeNonNegativeSeconds(
      policy?.orphanTimeoutSeconds,
      DEFAULT_SUBAGENT_LIVENESS_WATCHDOG_POLICY.orphanTimeoutSeconds,
    ),
    maxAbortCyclesPerRun: normalizeNonNegativeInteger(
      policy?.maxAbortCyclesPerRun,
      DEFAULT_SUBAGENT_LIVENESS_WATCHDOG_POLICY.maxAbortCyclesPerRun,
    ),
    controllerNudgeCooldownSeconds: normalizeNonNegativeSeconds(
      policy?.controllerNudgeCooldownSeconds,
      DEFAULT_SUBAGENT_LIVENESS_WATCHDOG_POLICY.controllerNudgeCooldownSeconds,
    ),
    sessionFallbackMaxAgeSeconds: normalizeNonNegativeSeconds(
      policy?.sessionFallbackMaxAgeSeconds,
      DEFAULT_SUBAGENT_LIVENESS_WATCHDOG_POLICY.sessionFallbackMaxAgeSeconds,
    ),
    controllerNotificationsEnabled:
      policy?.controllerNotificationsEnabled ??
      DEFAULT_SUBAGENT_LIVENESS_WATCHDOG_POLICY.controllerNotificationsEnabled,
  };
}

export function isOpenClawSubagentSupervisorEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean | undefined {
  const raw = env[OPENCLAW_SUBAGENT_SUPERVISOR_ENV]?.trim().toLowerCase();
  if (!raw) {
    return undefined;
  }
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export function createEmptySubagentLivenessWatchdogState(): SubagentLivenessWatchdogState {
  return {
    version: SUBAGENT_LIVENESS_WATCHDOG_STATE_VERSION,
    runs: {},
  };
}

export function resolveSubagentLivenessWatchdogStatePath(): string {
  return path.join(path.dirname(resolveSubagentRegistryPath()), "watchdog.json");
}

export function loadSubagentLivenessWatchdogStateFromDisk(): SubagentLivenessWatchdogState {
  const raw = loadJsonFile(resolveSubagentLivenessWatchdogStatePath());
  if (!raw || typeof raw !== "object") {
    return createEmptySubagentLivenessWatchdogState();
  }
  const state = raw as Partial<SubagentLivenessWatchdogState>;
  if (state.version !== SUBAGENT_LIVENESS_WATCHDOG_STATE_VERSION || !state.runs) {
    return createEmptySubagentLivenessWatchdogState();
  }
  return {
    version: SUBAGENT_LIVENESS_WATCHDOG_STATE_VERSION,
    runs: typeof state.runs === "object" ? state.runs : {},
    lastInspectAt: typeof state.lastInspectAt === "number" ? state.lastInspectAt : undefined,
  };
}

export function saveSubagentLivenessWatchdogStateToDisk(state: SubagentLivenessWatchdogState) {
  saveJsonFile(resolveSubagentLivenessWatchdogStatePath(), state);
}

export function planSubagentLivenessWatchdogActions(params: {
  runs: SubagentRunRecord[];
  state?: SubagentLivenessWatchdogState;
  policy?: SubagentLivenessWatchdogPolicy;
  annotationsByRunId?: Record<string, SubagentLivenessWatchdogRunAnnotation | undefined>;
  includeWaitActions?: boolean;
  now?: number;
}): SubagentLivenessWatchdogAction[] {
  const policy = resolveSubagentLivenessWatchdogPolicy(params.policy);
  if (!policy.enabled) {
    return [];
  }

  const now = params.now ?? Date.now();
  const state = params.state ?? createEmptySubagentLivenessWatchdogState();
  const latestRuns = dedupeLatestRunsByChildSessionKey(params.runs);
  const actions: SubagentLivenessWatchdogAction[] = [];

  for (const run of latestRuns) {
    const runId = run.runId?.trim();
    const childSessionKey = run.childSessionKey?.trim();
    if (!runId || !childSessionKey) {
      continue;
    }

    const annotation = params.annotationsByRunId?.[runId];
    if (annotation?.operationalState === "terminal" || annotation?.terminal) {
      if (!run.endedAt) {
        actions.push({
          runId,
          childSessionKey,
          controllerSessionKey:
            annotation?.controllerSessionKey?.trim() ||
            run.controllerSessionKey?.trim() ||
            run.requesterSessionKey?.trim(),
          requesterSessionKey: run.requesterSessionKey?.trim() || undefined,
          providerId: annotation?.providerId,
          subjectId: annotation?.subjectId,
          label: annotation?.label ?? run.label,
          kind: "reconcile_terminal",
          reason: "terminal_observation_requires_reconcile",
          message: annotation?.controllerNudgeText,
          ageMs: Math.max(0, now - resolveRunCreatedAt(run)),
        });
      }
      continue;
    }
    if (annotation?.operationalState === "paused") {
      continue;
    }
    if (annotation?.operationalState === "waiting_human") {
      continue;
    }

    const createdAt = resolveRunCreatedAt(run);
    const ageMs = Math.max(0, now - createdAt);
    const runState = state.runs[runId] ?? {};
    const controllerSessionKey =
      annotation?.controllerSessionKey?.trim() ||
      run.controllerSessionKey?.trim() ||
      run.requesterSessionKey?.trim();
    const common = {
      runId,
      childSessionKey,
      controllerSessionKey,
      requesterSessionKey: run.requesterSessionKey?.trim() || undefined,
      providerId: annotation?.providerId,
      subjectId: annotation?.subjectId,
      label: annotation?.label ?? run.label,
      ageMs,
    };

    if (!run.endedAt) {
      if (annotation?.lock?.state === "stale" && isControllerNudgeEligible(runState, policy, now)) {
        actions.push({
          ...common,
          kind: "nudge_controller",
          reason: "active_run_stale_lock",
          message:
            annotation.controllerNudgeText ??
            buildStaleLockNudgeMessage(childSessionKey, annotation.lock),
        });
        continue;
      }

      if (
        annotation?.orphan === true &&
        ageMs >= policy.orphanTimeoutSeconds * 1_000 &&
        !runState.orphanNotifiedAt
      ) {
        actions.push({
          ...common,
          kind: "record_orphan",
          reason: "active_run_orphan",
          message: annotation.controllerNudgeText,
        });
        continue;
      }

      if (!runState.softPromptedAt && ageMs >= policy.softTimeoutSeconds * 1_000) {
        actions.push({
          ...common,
          kind: "soft_prompt_child",
          reason: "active_run_soft_timeout",
          message: annotation?.softPromptText,
        });
        continue;
      }

      const hardAbortDueAt =
        typeof runState.softPromptedAt === "number"
          ? runState.softPromptedAt + policy.hardAbortGraceSeconds * 1_000
          : undefined;
      if (hardAbortDueAt !== undefined && now >= hardAbortDueAt) {
        const abortCycles = Math.max(0, runState.abortCycles ?? 0);
        if (abortCycles >= policy.maxAbortCyclesPerRun) {
          if (isControllerNudgeEligible(runState, policy, now)) {
            actions.push({
              ...common,
              kind: "escalate_controller",
              reason: "active_run_abort_cap_reached",
              message: annotation?.controllerNudgeText,
            });
          }
          continue;
        }
        actions.push({
          ...common,
          kind: "hard_abort_child",
          reason: "active_run_hard_timeout",
          message: annotation?.controllerNudgeText,
        });
      }
      if (params.includeWaitActions) {
        actions.push({
          ...common,
          kind: "wait_child",
          reason: "active_run_waiting",
          message: annotation?.controllerNudgeText,
        });
      }
      continue;
    }

    if (annotation?.requiresParentFollowup && isControllerNudgeEligible(runState, policy, now)) {
      actions.push({
        ...common,
        kind: "nudge_controller",
        reason: "ended_run_needs_parent_followup",
        message: annotation.controllerNudgeText,
      });
    }
  }

  return actions;
}

export function buildOpenClawSubagentSupervisorInputs(params: {
  registryRuns?: SubagentRunRecord[];
  sessions?: Record<string, Partial<SessionEntry> | undefined>;
  annotationsByRunId?: Record<string, SubagentLivenessWatchdogRunAnnotation | undefined>;
  lockObservationsBySessionKey?: Record<
    string,
    OpenClawSubagentSupervisorLockObservation | undefined
  >;
  terminalObservationsByRunId?: Record<
    string,
    OpenClawSubagentSupervisorTerminalObservation | undefined
  >;
  sidecarObservationsByRunId?: Record<
    string,
    OpenClawSubagentSupervisorSidecarObservation[] | undefined
  >;
  policy?: SubagentLivenessWatchdogPolicy;
  now?: number;
}): OpenClawSubagentSupervisorInputs {
  const policy = resolveSubagentLivenessWatchdogPolicy(params.policy);
  const now = params.now ?? Date.now();
  const registryRuns = params.registryRuns ?? [];
  const runs: SubagentRunRecord[] = [...registryRuns];
  const annotationsByRunId: Record<string, SubagentLivenessWatchdogRunAnnotation> = {};
  for (const [runId, annotation] of Object.entries(params.annotationsByRunId ?? {})) {
    if (annotation) {
      annotationsByRunId[runId] = annotation;
    }
  }

  for (const [sessionKey, entry] of Object.entries(params.sessions ?? {})) {
    if (!entry) {
      continue;
    }
    const childSessionKey = sessionKey.trim();
    const controllerSessionKey = resolveSpawnedSessionControllerKey(entry);
    if (!childSessionKey || !controllerSessionKey) {
      continue;
    }
    const runId = `session:${childSessionKey}`;
    if (annotationsByRunId[runId]?.operationalState === "paused") {
      continue;
    }
    const operationalState =
      annotationsByRunId[runId]?.operationalState ?? resolveSessionOperationalState(entry);
    if (!isSessionStoreFallbackFreshEnough({ entry, now, policy })) {
      continue;
    }
    runs.push(
      buildSubagentRunFromSessionEntry({
        runId,
        childSessionKey,
        controllerSessionKey,
        entry,
      }),
    );
    annotationsByRunId[runId] = {
      ...annotationsByRunId[runId],
      providerId: annotationsByRunId[runId]?.providerId ?? "session-store",
      subjectId: annotationsByRunId[runId]?.subjectId ?? childSessionKey,
      controllerSessionKey,
      lock:
        annotationsByRunId[runId]?.lock ?? params.lockObservationsBySessionKey?.[childSessionKey],
      terminal: annotationsByRunId[runId]?.terminal ?? params.terminalObservationsByRunId?.[runId],
      sidecars:
        annotationsByRunId[runId]?.sidecars ?? params.sidecarObservationsByRunId?.[runId] ?? [],
      operationalState,
      requiresParentFollowup:
        annotationsByRunId[runId]?.requiresParentFollowup ??
        resolveSessionRequiresParentFollowup(entry),
    };
  }

  return { runs, annotationsByRunId };
}

export function applySubagentLivenessWatchdogAction(
  state: SubagentLivenessWatchdogState,
  action: SubagentLivenessWatchdogAction,
  now = Date.now(),
): SubagentLivenessWatchdogState {
  const next: SubagentLivenessWatchdogState = {
    version: SUBAGENT_LIVENESS_WATCHDOG_STATE_VERSION,
    runs: { ...state.runs },
    lastInspectAt: now,
  };
  const current = next.runs[action.runId] ?? {};
  const entry: SubagentLivenessWatchdogRunState = {
    ...current,
    firstSeenAt: current.firstSeenAt ?? now,
    lastActionKind: action.kind,
    lastReason: action.reason,
  };

  if (action.kind === "soft_prompt_child") {
    entry.softPromptedAt = now;
  } else if (action.kind === "hard_abort_child") {
    entry.hardAbortedAt = now;
    entry.abortCycles = Math.max(0, entry.abortCycles ?? 0) + 1;
  } else if (action.kind === "record_orphan") {
    entry.orphanNotifiedAt = now;
  } else if (action.kind === "nudge_controller" || action.kind === "escalate_controller") {
    entry.controllerNudgedAt = now;
  }

  next.runs[action.runId] = entry;
  return next;
}

export function pruneSubagentLivenessWatchdogState(
  state: SubagentLivenessWatchdogState,
  activeRunIds: Iterable<string>,
  now = Date.now(),
): SubagentLivenessWatchdogState {
  const active = new Set(Array.from(activeRunIds, (runId) => runId.trim()).filter(Boolean));
  const runs: Record<string, SubagentLivenessWatchdogRunState> = {};
  for (const [runId, entry] of Object.entries(state.runs ?? {})) {
    if (active.has(runId)) {
      runs[runId] = entry;
    }
  }
  return {
    version: SUBAGENT_LIVENESS_WATCHDOG_STATE_VERSION,
    runs,
    lastInspectAt: now,
  };
}

function dedupeLatestRunsByChildSessionKey(runs: SubagentRunRecord[]): SubagentRunRecord[] {
  const latest = new Map<string, SubagentRunRecord>();
  for (const run of runs) {
    const childSessionKey = run.childSessionKey?.trim();
    if (!childSessionKey) {
      continue;
    }
    const existing = latest.get(childSessionKey);
    if (!existing || resolveRunCreatedAt(run) >= resolveRunCreatedAt(existing)) {
      latest.set(childSessionKey, run);
    }
  }
  return Array.from(latest.values()).toSorted(
    (a, b) => resolveRunCreatedAt(a) - resolveRunCreatedAt(b),
  );
}

function resolveRunCreatedAt(run: SubagentRunRecord): number {
  return Math.max(0, run.startedAt ?? run.sessionStartedAt ?? run.createdAt ?? 0);
}

function resolveSpawnedSessionControllerKey(entry: Partial<SessionEntry>): string | undefined {
  const spawnedBy = typeof entry.spawnedBy === "string" ? entry.spawnedBy.trim() : "";
  if (spawnedBy) {
    return spawnedBy;
  }
  const parentSessionKey =
    typeof entry.parentSessionKey === "string" ? entry.parentSessionKey.trim() : "";
  if (parentSessionKey) {
    return parentSessionKey;
  }
  return undefined;
}

function resolveSessionOperationalState(
  entry: Partial<SessionEntry>,
): SubagentLivenessWatchdogRunAnnotation["operationalState"] {
  switch (entry.status) {
    case "done":
    case "failed":
    case "killed":
    case "timeout":
      return "terminal";
    case "running":
      return "active";
    default:
      return typeof entry.endedAt === "number" ? "terminal" : "active";
  }
}

function resolveSessionRequiresParentFollowup(_entry: Partial<SessionEntry>): boolean {
  // Session-store terminal timestamps are completion evidence, not a parent follow-up request.
  // Follow-up retention is explicit provider/annotation truth.
  return false;
}

function isSessionStoreFallbackFreshEnough(params: {
  entry: Partial<SessionEntry>;
  now: number;
  policy: ResolvedSubagentLivenessWatchdogPolicy;
}): boolean {
  const lastActivityAt = resolveSessionStoreFallbackActivityAt(params.entry);
  if (typeof lastActivityAt !== "number") {
    return false;
  }
  const maxAgeMs = params.policy.sessionFallbackMaxAgeSeconds * 1_000;
  return Math.max(0, params.now - lastActivityAt) <= maxAgeMs;
}

function resolveSessionStoreFallbackActivityAt(entry: Partial<SessionEntry>): number | undefined {
  const values = [entry.updatedAt, entry.startedAt, entry.endedAt].filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0,
  );
  return values.length ? Math.max(...values) : undefined;
}

function buildSubagentRunFromSessionEntry(params: {
  runId: string;
  childSessionKey: string;
  controllerSessionKey: string;
  entry: Partial<SessionEntry>;
}): SubagentRunRecord {
  const createdAt = Math.max(0, params.entry.startedAt ?? params.entry.updatedAt ?? 0);
  const endedAt =
    resolveSessionOperationalState(params.entry) === "terminal"
      ? (params.entry.endedAt ?? params.entry.updatedAt)
      : undefined;
  return {
    runId: params.runId,
    childSessionKey: params.childSessionKey,
    controllerSessionKey: params.controllerSessionKey,
    requesterSessionKey: params.controllerSessionKey,
    requesterDisplayKey: params.controllerSessionKey,
    task: "session-level spawned subagent",
    cleanup: "keep",
    createdAt,
    startedAt: params.entry.startedAt,
    sessionStartedAt: params.entry.startedAt,
    endedAt,
    outcome: mapSessionStatusToOutcome(params.entry.status),
  };
}

function mapSessionStatusToOutcome(status: SessionEntry["status"] | undefined) {
  switch (status) {
    case "done":
      return { status: "ok" as const };
    case "killed":
      return { status: "error" as const, error: "session killed" };
    case "timeout":
      return { status: "timeout" as const, error: "session timeout" };
    case "failed":
      return { status: "error" as const, error: "session failed" };
    default:
      return undefined;
  }
}

function isControllerNudgeEligible(
  state: SubagentLivenessWatchdogRunState,
  policy: ResolvedSubagentLivenessWatchdogPolicy,
  now: number,
): boolean {
  if (typeof state.controllerNudgedAt !== "number") {
    return true;
  }
  return now - state.controllerNudgedAt >= policy.controllerNudgeCooldownSeconds * 1_000;
}

function buildStaleLockNudgeMessage(
  childSessionKey: string,
  lock: OpenClawSubagentSupervisorLockObservation,
): string {
  const reasons = lock.staleReasons?.length ? ` (${lock.staleReasons.join(", ")})` : "";
  const location = lock.lockPath ? ` at ${lock.lockPath}` : "";
  return `Subagent supervisor: ${childSessionKey} has a stale session lock${location}${reasons}; reconcile before aborting.`;
}

function normalizeNonNegativeSeconds(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.floor(value));
}

function normalizeNonNegativeInteger(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.floor(value));
}
