import path from "node:path";
import { loadJsonFile, saveJsonFile } from "../infra/json-file.js";
import { resolveSubagentRegistryPath } from "./subagent-registry.store.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export const SUBAGENT_LIVENESS_WATCHDOG_STATE_VERSION = 1 as const;

export const DEFAULT_SUBAGENT_LIVENESS_WATCHDOG_POLICY = {
  enabled: false,
  softTimeoutSeconds: 15 * 60,
  hardAbortGraceSeconds: 15 * 60,
  orphanTimeoutSeconds: 60 * 60,
  maxAbortCyclesPerRun: 2,
  controllerNudgeCooldownSeconds: 3 * 60 * 60,
} as const;

export type SubagentLivenessWatchdogPolicy = {
  enabled?: boolean;
  softTimeoutSeconds?: number;
  hardAbortGraceSeconds?: number;
  orphanTimeoutSeconds?: number;
  maxAbortCyclesPerRun?: number;
  controllerNudgeCooldownSeconds?: number;
};

export type ResolvedSubagentLivenessWatchdogPolicy = Required<SubagentLivenessWatchdogPolicy>;

export type SubagentLivenessWatchdogRunAnnotation = {
  providerId?: string;
  subjectId?: string;
  label?: string;
  operationalState?: "active" | "terminal" | "paused" | "waiting_human";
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
  | "soft_prompt_child"
  | "hard_abort_child"
  | "nudge_controller"
  | "record_orphan"
  | "escalate_controller";

export type SubagentLivenessWatchdogReason =
  | "active_run_soft_timeout"
  | "active_run_hard_timeout"
  | "active_run_abort_cap_reached"
  | "active_run_orphan"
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

export function resolveSubagentLivenessWatchdogPolicy(
  policy?: SubagentLivenessWatchdogPolicy,
): ResolvedSubagentLivenessWatchdogPolicy {
  return {
    enabled: policy?.enabled ?? DEFAULT_SUBAGENT_LIVENESS_WATCHDOG_POLICY.enabled,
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
  };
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
    if (annotation?.operationalState === "terminal" || annotation?.operationalState === "paused") {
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
