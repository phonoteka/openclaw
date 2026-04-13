import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import type { SubagentRunOutcome } from "./subagent-announce-output.js";
import {
  SUBAGENT_ENDED_OUTCOME_ERROR,
  SUBAGENT_ENDED_OUTCOME_OK,
  SUBAGENT_ENDED_OUTCOME_TIMEOUT,
  SUBAGENT_ENDED_REASON_COMPLETE,
  SUBAGENT_ENDED_REASON_ERROR,
  SUBAGENT_ENDED_REASON_KILLED,
  SUBAGENT_ENDED_REASON_TIMEOUT,
  SUBAGENT_ENDED_REASON_WAIT_RETRY_EXHAUSTED,
  SUBAGENT_TARGET_KIND_SUBAGENT,
  type SubagentLifecycleEndedOutcome,
  type SubagentLifecycleEndedReason,
} from "./subagent-lifecycle-events.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export function runOutcomesEqual(
  a: SubagentRunOutcome | undefined,
  b: SubagentRunOutcome | undefined,
): boolean {
  if (!a && !b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  if (a.status !== b.status) {
    return false;
  }
  if (a.status === "error" && b.status === "error") {
    return (a.error ?? "") === (b.error ?? "");
  }
  return true;
}

export function resolveLifecycleOutcomeFromRunOutcome(
  outcome: SubagentRunOutcome | undefined,
): SubagentLifecycleEndedOutcome {
  if (outcome?.status === "error") {
    return SUBAGENT_ENDED_OUTCOME_ERROR;
  }
  if (outcome?.status === "timeout") {
    return SUBAGENT_ENDED_OUTCOME_TIMEOUT;
  }
  return SUBAGENT_ENDED_OUTCOME_OK;
}

function isKilledSubagentOutcome(entry: SubagentRunRecord): boolean {
  if (
    entry.endedReason === SUBAGENT_ENDED_REASON_KILLED ||
    entry.suppressAnnounceReason === "killed"
  ) {
    return true;
  }
  if (entry.outcome?.status !== "error") {
    return false;
  }
  return (
    typeof entry.outcome.error === "string" && entry.outcome.error.trim().toLowerCase() === "killed"
  );
}

export function resolveNormalizedTerminalEndedReason(
  entry: Pick<SubagentRunRecord, "endedReason" | "outcome" | "suppressAnnounceReason">,
): SubagentLifecycleEndedReason | undefined {
  const status = entry.outcome?.status;
  if (status === "ok") {
    return SUBAGENT_ENDED_REASON_COMPLETE;
  }
  if (status === "timeout") {
    return SUBAGENT_ENDED_REASON_TIMEOUT;
  }
  if (status === "error") {
    if (isKilledSubagentOutcome(entry as SubagentRunRecord)) {
      return SUBAGENT_ENDED_REASON_KILLED;
    }
    if (entry.endedReason === SUBAGENT_ENDED_REASON_WAIT_RETRY_EXHAUSTED) {
      return SUBAGENT_ENDED_REASON_WAIT_RETRY_EXHAUSTED;
    }
    return SUBAGENT_ENDED_REASON_ERROR;
  }
  return entry.endedReason;
}

export function normalizeTerminalSubagentRunState(
  entry: SubagentRunRecord,
  options: {
    lifecycleStage?: string;
    forceLifecycleStage?: boolean;
  } = {},
): boolean {
  let mutated = false;
  const normalizedReason = resolveNormalizedTerminalEndedReason(entry);
  if (normalizedReason && entry.endedReason !== normalizedReason) {
    entry.endedReason = normalizedReason;
    mutated = true;
  }
  if (entry.waitRetryCount !== undefined) {
    entry.waitRetryCount = undefined;
    mutated = true;
  }
  if (entry.lastWaitRetryAt !== undefined) {
    entry.lastWaitRetryAt = undefined;
    mutated = true;
  }
  if (entry.scheduledWaitRetryAt !== undefined) {
    entry.scheduledWaitRetryAt = undefined;
    mutated = true;
  }
  if (entry.lifecycleError !== undefined) {
    if (entry.finalLifecycleError !== entry.lifecycleError) {
      entry.finalLifecycleError = entry.lifecycleError;
    }
    entry.lifecycleError = undefined;
    mutated = true;
  }
  const terminalStage = options.lifecycleStage ?? "commit-ended";
  if (
    options.forceLifecycleStage === true ||
    entry.lifecycleStage === undefined ||
    entry.lifecycleStage === "wait"
  ) {
    if (entry.lifecycleStage !== terminalStage) {
      entry.lifecycleStage = terminalStage;
      mutated = true;
    }
  }
  return mutated;
}

export async function emitSubagentEndedHookOnce(params: {
  entry: SubagentRunRecord;
  reason: SubagentLifecycleEndedReason;
  sendFarewell?: boolean;
  accountId?: string;
  outcome?: SubagentLifecycleEndedOutcome;
  error?: string;
  inFlightRunIds: Set<string>;
  persist: () => void;
}) {
  const runId = params.entry.runId.trim();
  if (!runId) {
    return false;
  }
  if (params.entry.endedHookEmittedAt) {
    return false;
  }
  if (params.inFlightRunIds.has(runId)) {
    return false;
  }

  params.inFlightRunIds.add(runId);
  try {
    const hookRunner = getGlobalHookRunner();
    if (!hookRunner) {
      return false;
    }
    if (hookRunner?.hasHooks("subagent_ended")) {
      await hookRunner.runSubagentEnded(
        {
          targetSessionKey: params.entry.childSessionKey,
          targetKind: SUBAGENT_TARGET_KIND_SUBAGENT,
          reason: params.reason,
          sendFarewell: params.sendFarewell,
          accountId: params.accountId,
          runId: params.entry.runId,
          endedAt: params.entry.endedAt,
          outcome: params.outcome,
          error: params.error,
        },
        {
          runId: params.entry.runId,
          childSessionKey: params.entry.childSessionKey,
          requesterSessionKey: params.entry.requesterSessionKey,
        },
      );
    }
    params.entry.endedHookEmittedAt = Date.now();
    params.persist();
    return true;
  } catch {
    return false;
  } finally {
    params.inFlightRunIds.delete(runId);
  }
}
