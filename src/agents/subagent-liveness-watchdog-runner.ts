import crypto from "node:crypto";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { callGateway } from "../gateway/call.js";
import { loadCombinedSessionStoreForGateway } from "../gateway/session-utils.js";
import { formatErrorMessage } from "../infra/errors.js";
import { inspectSessionWriteLock } from "./session-write-lock.js";
import { killSubagentRunAdmin } from "./subagent-control.js";
import {
  applySubagentLivenessWatchdogAction,
  buildOpenClawSubagentSupervisorInputs,
  createEmptySubagentLivenessWatchdogState,
  loadSubagentLivenessWatchdogStateFromDisk,
  planSubagentLivenessWatchdogActions,
  pruneSubagentLivenessWatchdogState,
  resolveSubagentLivenessWatchdogPolicy,
  saveSubagentLivenessWatchdogStateToDisk,
  type SubagentLivenessWatchdogAction,
  type SubagentLivenessWatchdogPolicy,
  type SubagentLivenessWatchdogRunAnnotation,
  type SubagentLivenessWatchdogState,
  type OpenClawSubagentSupervisorInputs,
  type OpenClawSubagentSupervisorLockObservation,
} from "./subagent-liveness-watchdog.js";
import { loadSubagentRegistryFromDisk } from "./subagent-registry.store.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export type SubagentLivenessWatchdogRunnerDeps = {
  loadRuns?: () => SubagentRunRecord[];
  loadSupervisorInputs?: (params: {
    cfg: OpenClawConfig;
    registryRuns: SubagentRunRecord[];
    policy: SubagentLivenessWatchdogPolicy | undefined;
    now: number;
  }) => OpenClawSubagentSupervisorInputs | Promise<OpenClawSubagentSupervisorInputs>;
  loadState?: () => SubagentLivenessWatchdogState;
  saveState?: (state: SubagentLivenessWatchdogState) => void;
  sendSession?: (params: {
    sessionKey: string;
    message: string;
    idempotencyKey: string;
  }) => Promise<void>;
  abortSubagent?: (params: { cfg: OpenClawConfig; sessionKey: string }) => Promise<void>;
  now?: () => number;
};

export type SubagentLivenessWatchdogRunResult = {
  planned: SubagentLivenessWatchdogAction[];
  executed: SubagentLivenessWatchdogAction[];
  errors: Array<{ action: SubagentLivenessWatchdogAction; error: string }>;
  state: SubagentLivenessWatchdogState;
};

export type SubagentLivenessWatchdogService = {
  stop: () => void;
  updateConfig: (cfg: OpenClawConfig) => void;
};

export function startSubagentLivenessWatchdogService(params: {
  cfg: OpenClawConfig;
  intervalMs?: number;
  log?: { info?: (message: string) => void; warn?: (message: string) => void };
  deps?: SubagentLivenessWatchdogRunnerDeps;
}): SubagentLivenessWatchdogService {
  let cfg = params.cfg;
  let stopped = false;
  let running = false;
  const intervalMs = Math.max(1_000, Math.floor(params.intervalMs ?? 60_000));
  const runOnce = () => {
    if (stopped || running) {
      return;
    }
    running = true;
    void runSubagentLivenessWatchdogOnce({
      cfg,
      deps: params.deps,
    })
      .then((result) => {
        if (result.executed.length > 0 || result.errors.length > 0) {
          params.log?.info?.(
            `subagent liveness watchdog planned=${result.planned.length} executed=${result.executed.length} errors=${result.errors.length}`,
          );
        }
      })
      .catch((error) => {
        params.log?.warn?.(`subagent liveness watchdog failed: ${formatErrorMessage(error)}`);
      })
      .finally(() => {
        running = false;
      });
  };

  const timer = setInterval(runOnce, intervalMs);
  timer.unref?.();
  runOnce();

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    updateConfig: (nextCfg) => {
      cfg = nextCfg;
    },
  };
}

export async function runSubagentLivenessWatchdogOnce(params: {
  cfg: OpenClawConfig;
  policy?: SubagentLivenessWatchdogPolicy;
  annotationsByRunId?: Record<string, SubagentLivenessWatchdogRunAnnotation | undefined>;
  reportOnly?: boolean;
  includeWaitActions?: boolean;
  deps?: SubagentLivenessWatchdogRunnerDeps;
}): Promise<SubagentLivenessWatchdogRunResult> {
  const deps = params.deps ?? {};
  const now = deps.now?.() ?? Date.now();
  const registryRuns = deps.loadRuns?.() ?? Array.from(loadSubagentRegistryFromDisk().values());
  const policy = params.policy ?? params.cfg.agents?.defaults?.subagents?.watchdog;
  const supervisorInputs = deps.loadSupervisorInputs
    ? await deps.loadSupervisorInputs({ cfg: params.cfg, registryRuns, policy, now })
    : await buildDefaultOpenClawSubagentSupervisorInputs(params.cfg, registryRuns, policy, now);
  let state = deps.loadState?.() ?? loadSubagentLivenessWatchdogStateFromDisk();
  state = pruneSubagentLivenessWatchdogState(
    state,
    resolveStateRetainedRunIds(supervisorInputs),
    now,
  );
  const planned = planSubagentLivenessWatchdogActions({
    runs: supervisorInputs.runs,
    state,
    policy,
    annotationsByRunId: {
      ...supervisorInputs.annotationsByRunId,
      ...params.annotationsByRunId,
    },
    includeWaitActions: params.includeWaitActions,
    now,
  });

  const executed: SubagentLivenessWatchdogAction[] = [];
  const errors: Array<{ action: SubagentLivenessWatchdogAction; error: string }> = [];
  if (!params.reportOnly) {
    for (const action of planned) {
      try {
        await executeSubagentLivenessWatchdogAction({
          cfg: params.cfg,
          action,
          deps,
        });
        state = applySubagentLivenessWatchdogAction(state, action, now);
        executed.push(action);
      } catch (error) {
        errors.push({ action, error: formatErrorMessage(error) });
      }
    }
  }

  state = {
    version: state.version ?? createEmptySubagentLivenessWatchdogState().version,
    runs: state.runs ?? {},
    lastInspectAt: now,
  };
  (deps.saveState ?? saveSubagentLivenessWatchdogStateToDisk)(state);

  return { planned, executed, errors, state };
}

function resolveStateRetainedRunIds(inputs: OpenClawSubagentSupervisorInputs): string[] {
  return inputs.runs
    .filter((run) => {
      const runId = run.runId?.trim();
      if (!runId) {
        return false;
      }
      const annotation = inputs.annotationsByRunId[runId];
      if (annotation?.operationalState === "terminal" || run.endedAt) {
        return annotation?.requiresParentFollowup === true;
      }
      return true;
    })
    .map((run) => run.runId?.trim() ?? "")
    .filter(Boolean);
}

async function executeSubagentLivenessWatchdogAction(params: {
  cfg: OpenClawConfig;
  action: SubagentLivenessWatchdogAction;
  deps: SubagentLivenessWatchdogRunnerDeps;
}) {
  const action = params.action;
  if (action.kind === "wait_child" || action.kind === "reconcile_terminal") {
    return;
  }
  if (action.kind === "record_orphan") {
    return;
  }

  if (action.kind === "hard_abort_child") {
    await (params.deps.abortSubagent ?? defaultAbortSubagent)({
      cfg: params.cfg,
      sessionKey: action.childSessionKey,
    });
    if (
      action.controllerSessionKey &&
      action.message &&
      shouldSendControllerWatchdogMessage(params.cfg)
    ) {
      await sendWatchdogMessage({
        deps: params.deps,
        sessionKey: action.controllerSessionKey,
        message: action.message,
        idempotencyKey: buildActionIdempotencyKey(action, "after-abort"),
      });
    }
    return;
  }

  const sessionKey =
    action.kind === "soft_prompt_child" ? action.childSessionKey : action.controllerSessionKey;
  if (!sessionKey) {
    return;
  }
  if (action.kind !== "soft_prompt_child" && !shouldSendControllerWatchdogMessage(params.cfg)) {
    return;
  }
  await sendWatchdogMessage({
    deps: params.deps,
    sessionKey,
    message: action.message ?? buildDefaultWatchdogMessage(action),
    idempotencyKey: buildActionIdempotencyKey(action),
  });
}

function shouldSendControllerWatchdogMessage(cfg: OpenClawConfig): boolean {
  return resolveSubagentLivenessWatchdogPolicy(cfg.agents?.defaults?.subagents?.watchdog)
    .controllerNotificationsEnabled;
}

async function buildDefaultOpenClawSubagentSupervisorInputs(
  cfg: OpenClawConfig,
  registryRuns: SubagentRunRecord[],
  policy: SubagentLivenessWatchdogPolicy | undefined,
  now: number,
): Promise<OpenClawSubagentSupervisorInputs> {
  const sessions = loadCombinedSessionStoreForGateway(cfg).store;
  const lockObservationsBySessionKey = await buildSessionLockObservations(sessions);
  return buildOpenClawSubagentSupervisorInputs({
    registryRuns,
    sessions,
    lockObservationsBySessionKey,
    policy,
    now,
  });
}

async function buildSessionLockObservations(
  sessions: Record<string, { sessionFile?: string } | undefined>,
): Promise<Record<string, OpenClawSubagentSupervisorLockObservation>> {
  const out: Record<string, OpenClawSubagentSupervisorLockObservation> = {};
  for (const [sessionKey, entry] of Object.entries(sessions)) {
    if (!entry?.sessionFile) {
      continue;
    }
    const inspection = await inspectSessionWriteLock({ sessionFile: entry.sessionFile });
    if (!inspection) {
      continue;
    }
    out[sessionKey] = {
      state: inspection.stale ? "stale" : "held",
      lockPath: inspection.lockPath,
      ageMs: inspection.ageMs,
      pid: inspection.pid,
      pidAlive: inspection.pidAlive,
      staleReasons: inspection.staleReasons,
    };
  }
  return out;
}

async function sendWatchdogMessage(params: {
  deps: SubagentLivenessWatchdogRunnerDeps;
  sessionKey: string;
  message: string;
  idempotencyKey: string;
}) {
  await (params.deps.sendSession ?? defaultSendSession)({
    sessionKey: params.sessionKey,
    message: params.message,
    idempotencyKey: params.idempotencyKey,
  });
}

async function defaultSendSession(params: {
  sessionKey: string;
  message: string;
  idempotencyKey: string;
}) {
  await callGateway({
    method: "sessions.send",
    params: {
      key: params.sessionKey,
      message: params.message,
      timeoutMs: 0,
      idempotencyKey: params.idempotencyKey,
    },
    expectFinal: false,
  });
}

async function defaultAbortSubagent(params: { cfg: OpenClawConfig; sessionKey: string }) {
  await killSubagentRunAdmin(params);
}

function buildActionIdempotencyKey(
  action: SubagentLivenessWatchdogAction,
  suffix: string = action.kind,
): string {
  const stable = [
    "subagent-liveness-watchdog",
    action.kind,
    action.reason,
    action.providerId ?? "core",
    action.subjectId ?? action.runId,
    suffix,
  ].join(":");
  return crypto.createHash("sha256").update(stable).digest("hex");
}

function buildDefaultWatchdogMessage(action: SubagentLivenessWatchdogAction): string {
  if (action.kind === "soft_prompt_child") {
    return [
      "Watchdog fail-fast: this subagent run appears stale.",
      "Stop extending the run. In this turn either finalize or post a concise work-so-far report with blocker and next recovery step.",
    ].join(" ");
  }
  if (action.kind === "escalate_controller") {
    return `Subagent watchdog escalation: abort cap reached for ${action.childSessionKey}; reconcile or recover this run.`;
  }
  return `Subagent watchdog nudge: ${action.childSessionKey} needs parent follow-up.`;
}
