import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { cleanupBrowserSessionsForLifecycleEnd } from "../browser-lifecycle-cleanup.js";
import { emitDiagnosticEvent } from "../infra/diagnostic-events.js";
import { formatErrorMessage, readErrorName } from "../infra/errors.js";
import { defaultRuntime } from "../runtime.js";
import { emitSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import {
  completeTaskRunByRunId,
  failTaskRunByRunId,
  setDetachedTaskDeliveryStatusByRunId,
} from "../tasks/task-executor.js";
import { normalizeDeliveryContext } from "../utils/delivery-context.js";
import type { SubagentAnnounceDeliveryResult } from "./subagent-announce-dispatch.js";
import {
  captureSubagentCompletionReply,
  runSubagentAnnounceFlow,
  type SubagentRunOutcome,
} from "./subagent-announce.js";
import {
  SUBAGENT_ENDED_REASON_COMPLETE,
  type SubagentLifecycleEndedReason,
} from "./subagent-lifecycle-events.js";
import {
  buildParentInboxTerminalPayload,
  isParentInboxAuthoritativeEnabled,
  readParentInboxTerminalPayloadForRun,
  shadowWriteParentInboxTerminalEvent,
  shouldWriteParentInboxProjection,
} from "./subagent-parent-inbox-shadow.js";
import {
  resolveCleanupCompletionReason,
  resolveDeferredCleanupDecision,
} from "./subagent-registry-cleanup.js";
import {
  normalizeTerminalSubagentRunState,
  runOutcomesEqual,
} from "./subagent-registry-completion.js";
import {
  ANNOUNCE_COMPLETION_HARD_EXPIRY_MS,
  ANNOUNCE_EXPIRY_MS,
  capFrozenResultText,
  logAnnounceGiveUp,
  MAX_ANNOUNCE_RETRY_COUNT,
  MIN_ANNOUNCE_RETRY_DELAY_MS,
  persistSubagentSessionTiming,
  resolveAnnounceRetryDelayMs,
  safeRemoveAttachmentsDir,
} from "./subagent-registry-helpers.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import type {
  SubagentAnnounceQueueStatus,
  SubagentPostEndHookStatus,
} from "./subagent-registry.types.js";
import {
  persistSubagentTerminalTombstone,
  recoverParentInboxTerminalPayloadFromTombstoneByRunId,
} from "./subagent-terminal-tombstones.js";

const SUBAGENT_TERMINAL_ORDER_DIAG_ENV = "OPENCLAW_SUBAGENT_TERMINAL_ORDER_DIAG";

function isSubagentTerminalOrderDiagEnabled(): boolean {
  const raw = process.env[SUBAGENT_TERMINAL_ORDER_DIAG_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function emitSubagentTerminalOrderDiagnostic(params: {
  entry: SubagentRunRecord;
  phase: "durable-commit" | "announce-attempt";
  durableSessionTimingPersisted?: boolean;
}) {
  if (!isSubagentTerminalOrderDiagEnabled()) {
    return;
  }
  emitDiagnosticEvent({
    type: "subagent.terminal.order",
    phase: params.phase,
    childRunId: params.entry.runId,
    parentRunId: params.entry.requesterSessionKey,
    requesterSessionKey: params.entry.requesterSessionKey,
    childSessionKey: params.entry.childSessionKey,
    completionSignalStatus: params.entry.completionSignalStatus,
    terminalStatus: params.entry.outcome?.status,
    endedAt: params.entry.endedAt,
    durableSessionTimingPersisted: params.durableSessionTimingPersisted,
  });
}

function emitSubagentTerminalDiagnosticOnce(entry: SubagentRunRecord): boolean {
  if (typeof entry.terminalDiagnosticEmittedAt === "number") {
    return false;
  }
  const payload = buildParentInboxTerminalPayload(entry);
  const artifactRefs = Array.isArray(payload.artifactRefs)
    ? payload.artifactRefs.filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      )
    : undefined;
  entry.terminalDiagnosticEmittedAt = Date.now();
  emitDiagnosticEvent({
    type: "subagent.terminal",
    parentRunId: payload.parentRunId,
    subagentRunId: payload.subagentRunId,
    requesterSessionKey: entry.requesterSessionKey,
    childSessionKey: entry.childSessionKey,
    terminalStatus: payload.terminalStatus,
    endedReason: payload.endedReason,
    endedAt: typeof entry.endedAt === "number" ? entry.endedAt : Date.now(),
    outputSummary: payload.outputSummary,
    artifactRefs,
    completionSignalStatus: entry.completionSignalStatus,
    completionSignalPath: entry.completionSignalPath,
    idempotencyKey: payload.idempotencyKey,
  });
  return true;
}

export function createSubagentRegistryLifecycleController(params: {
  runs: Map<string, SubagentRunRecord>;
  resumedRuns: Set<string>;
  subagentAnnounceTimeoutMs: number;
  persist(): void;
  clearPendingLifecycleError(runId: string): void;
  countPendingDescendantRuns(rootSessionKey: string): number;
  suppressAnnounceForSteerRestart(entry?: SubagentRunRecord): boolean;
  shouldEmitEndedHookForRun(args: {
    entry: SubagentRunRecord;
    reason: SubagentLifecycleEndedReason;
  }): boolean;
  emitSubagentEndedHookForRun(args: {
    entry: SubagentRunRecord;
    reason?: SubagentLifecycleEndedReason;
    sendFarewell?: boolean;
    accountId?: string;
  }): Promise<void>;
  notifyContextEngineSubagentEnded(args: {
    childSessionKey: string;
    reason: "completed" | "deleted";
    workspaceDir?: string;
  }): Promise<void>;
  resumeSubagentRun(runId: string): void;
  captureSubagentCompletionReply: typeof captureSubagentCompletionReply;
  cleanupBrowserSessionsForLifecycleEnd?: typeof cleanupBrowserSessionsForLifecycleEnd;
  runSubagentAnnounceFlow: typeof runSubagentAnnounceFlow;
  warn(message: string, meta?: Record<string, unknown>): void;
}) {
  const maskRunId = (runId: string): string => {
    const trimmed = runId.trim();
    if (!trimmed) {
      return "unknown";
    }
    if (trimmed.length <= 8) {
      return "***";
    }
    return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
  };

  const maskSessionKey = (sessionKey: string): string => {
    const trimmed = sessionKey.trim();
    if (!trimmed) {
      return "unknown";
    }
    const prefix = trimmed.split(":").slice(0, 2).join(":") || "session";
    return `${prefix}:…`;
  };

  const buildSafeLifecycleErrorMeta = (err: unknown): Record<string, string> => {
    const message = formatErrorMessage(err);
    const name = readErrorName(err);
    return name ? { name, message } : { message };
  };

  const safeSetSubagentTaskDeliveryStatus = (args: {
    runId: string;
    childSessionKey: string;
    deliveryStatus: "delivered" | "failed";
  }) => {
    try {
      setDetachedTaskDeliveryStatusByRunId({
        runId: args.runId,
        runtime: "subagent",
        sessionKey: args.childSessionKey,
        deliveryStatus: args.deliveryStatus,
      });
    } catch (err) {
      params.warn("failed to update subagent background task delivery state", {
        error: buildSafeLifecycleErrorMeta(err),
        runId: maskRunId(args.runId),
        childSessionKey: maskSessionKey(args.childSessionKey),
        deliveryStatus: args.deliveryStatus,
      });
    }
  };

  const persistCleanupTombstone = async (args: {
    entry: SubagentRunRecord;
    cleanup: "delete" | "keep";
    cleanupCompletedAt: number;
    recoveryStatus: "not-needed" | "recovered" | "pending" | "failed";
  }) => {
    try {
      const result = await persistSubagentTerminalTombstone(args.entry, {
        cleanup: args.cleanup,
        cleanupCompletedAt: args.cleanupCompletedAt,
        recoveryStatus: args.recoveryStatus,
      });
      if (result.enabled) {
        await recoverParentInboxTerminalPayloadFromTombstoneByRunId(args.entry.runId);
      }
    } catch (err) {
      params.warn("failed to persist subagent terminal tombstone", {
        err,
        runId: args.entry.runId,
        childSessionKey: args.entry.childSessionKey,
        requesterSessionKey: args.entry.requesterSessionKey,
      });
    }
  };

  const safeFinalizeSubagentTaskRun = (args: {
    entry: SubagentRunRecord;
    outcome: SubagentRunOutcome;
  }) => {
    const endedAt = args.entry.endedAt ?? Date.now();
    const lastEventAt = endedAt;
    try {
      if (args.outcome.status === "ok") {
        completeTaskRunByRunId({
          runId: args.entry.runId,
          runtime: "subagent",
          sessionKey: args.entry.childSessionKey,
          endedAt,
          lastEventAt,
          progressSummary: args.entry.frozenResultText ?? undefined,
          terminalSummary: null,
        });
        return;
      }
      failTaskRunByRunId({
        runId: args.entry.runId,
        runtime: "subagent",
        sessionKey: args.entry.childSessionKey,
        status: args.outcome.status === "timeout" ? "timed_out" : "failed",
        endedAt,
        lastEventAt,
        error: args.outcome.status === "error" ? args.outcome.error : undefined,
        progressSummary: args.entry.frozenResultText ?? undefined,
        terminalSummary: null,
      });
    } catch (err) {
      params.warn("failed to finalize subagent background task state", {
        error: buildSafeLifecycleErrorMeta(err),
        runId: maskRunId(args.entry.runId),
        childSessionKey: maskSessionKey(args.entry.childSessionKey),
        outcomeStatus: args.outcome.status,
      });
    }
  };

  const freezeRunResultAtCompletion = async (entry: SubagentRunRecord): Promise<boolean> => {
    if (entry.frozenResultText !== undefined) {
      return false;
    }
    try {
      const captured = await params.captureSubagentCompletionReply(entry.childSessionKey, {
        waitForReply: entry.expectsCompletionMessage === true,
      });
      entry.frozenResultText = captured?.trim() ? capFrozenResultText(captured) : null;
    } catch {
      entry.frozenResultText = null;
    }
    entry.frozenResultCapturedAt = Date.now();
    return true;
  };

  /**
   * Ensures a durable completion signal is captured for completion-message subagent runs
   * before downstream announcement delivery is attempted.
   *
   * @precondition entry refers to the run currently entering terminal completion flow.
   * @postcondition if `expectsCompletionMessage` is true and no completion signal status is set,
   * the entry gains `completionSignalStatus: "persisted"`, `completionSignalPath: "runtime-event"`,
   * and both attempt/timestamp fields for replay-safe observability.
   * @postcondition if `expectsCompletionMessage` is not true, no completion-signal fields are mutated.
   * @postcondition on repeated calls after initial persistence, the signal status and path are kept stable.
   * @mutates entry
   * @sideeffects updates completion signal metadata in the mutable run record for durability checks.
   */
  const persistCompletionSignalState = (entry: SubagentRunRecord, now = Date.now()): boolean => {
    if (entry.expectsCompletionMessage !== true) {
      return false;
    }
    if (entry.completionSignalStatus != null && entry.completionSignalStatus !== "pending") {
      return false;
    }
    const nextAttempt = (entry.completionSignalAttempts ?? 0) + 1;
    entry.completionSignalAttempts = nextAttempt;
    entry.completionSignalLastAttemptAt = now;
    entry.completionSignalStatus = "persisted";
    entry.completionSignalAt = now;
    entry.completionSignalPath = "runtime-event";
    return true;
  };

  const resolveCompletionSignalPath = (
    result: SubagentAnnounceDeliveryResult,
  ): SubagentRunRecord["completionSignalPath"] => {
    if (result.path === "queued") {
      return "session-queue";
    }
    if (result.path === "steered") {
      return "session-queue";
    }
    if (result.path === "direct") {
      return "direct-agent";
    }
    return "runtime-event";
  };

  const recordAnnounceDeliveryResult = (
    entry: SubagentRunRecord,
    result: SubagentAnnounceDeliveryResult,
    now = Date.now(),
  ): boolean => {
    let mutated = false;
    const queuePhase = result.phases?.find((phase) => phase.phase === "queue-primary");
    const queueStatus = queuePhase?.queueOutcome as SubagentAnnounceQueueStatus | undefined;
    if (queueStatus && entry.announceQueueStatus !== queueStatus) {
      entry.announceQueueStatus = queueStatus;
      entry.announceQueueAt = now;
      mutated = true;
    }
    if (queuePhase?.error && entry.announceQueueError !== queuePhase.error) {
      entry.announceQueueError = queuePhase.error;
      mutated = true;
    }
    if (entry.expectsCompletionMessage !== true) {
      return mutated;
    }
    const nextPath = resolveCompletionSignalPath(result);
    if (entry.completionSignalPath !== nextPath) {
      entry.completionSignalPath = nextPath;
      mutated = true;
    }
    if (result.delivered) {
      const nextStatus =
        result.path === "queued" ? "queued" : result.path === "steered" ? "steered" : "delivered";
      if (entry.completionSignalStatus !== nextStatus) {
        entry.completionSignalStatus = nextStatus;
        mutated = true;
      }
      if (entry.completionSignalError !== undefined) {
        entry.completionSignalError = undefined;
        mutated = true;
      }
      if (entry.completionSignalAt !== now) {
        entry.completionSignalAt = now;
        mutated = true;
      }
      return mutated;
    }
    if (entry.completionSignalStatus !== "failed") {
      entry.completionSignalStatus = "failed";
      mutated = true;
    }
    const nextError =
      result.error ??
      queuePhase?.error ??
      (queueStatus === "dropped" ? "announce queue dropped completion signal" : undefined);
    if (nextError && entry.completionSignalError !== nextError) {
      entry.completionSignalError = nextError;
      mutated = true;
    }
    if (entry.completionSignalAt !== now) {
      entry.completionSignalAt = now;
      mutated = true;
    }
    return mutated;
  };

  const setPostEndHookStatus = (
    entry: SubagentRunRecord,
    status: SubagentPostEndHookStatus,
    options?: {
      error?: string;
      failedAt?: number;
      nextRetryAt?: number;
      recoveryAction?: string;
      countAttempt?: boolean;
    },
  ): boolean => {
    const now = Date.now();
    let mutated = false;
    const shouldCountAttempt = options?.countAttempt ?? status === "pending";
    const nextAttempts = shouldCountAttempt
      ? (entry.postEndHookAttempts ?? 0) + 1
      : entry.postEndHookAttempts;
    if (entry.postEndHookStatus !== status) {
      entry.postEndHookStatus = status;
      mutated = true;
    }
    if (entry.postEndHookAttemptedAt !== now) {
      entry.postEndHookAttemptedAt = now;
      mutated = true;
    }
    if (nextAttempts !== undefined && entry.postEndHookAttempts !== nextAttempts) {
      entry.postEndHookAttempts = nextAttempts;
      mutated = true;
    }
    if (options?.error !== undefined && entry.postEndHookError !== options.error) {
      entry.postEndHookError = options.error;
      mutated = true;
    }
    if (options?.failedAt !== undefined && entry.postEndHookFailedAt !== options.failedAt) {
      entry.postEndHookFailedAt = options.failedAt;
      mutated = true;
    }
    if (
      options?.nextRetryAt !== undefined &&
      entry.postEndHookNextRetryAt !== options.nextRetryAt
    ) {
      entry.postEndHookNextRetryAt = options.nextRetryAt;
      mutated = true;
    }
    if (
      options?.recoveryAction !== undefined &&
      entry.postEndHookRecoveryAction !== options.recoveryAction
    ) {
      entry.postEndHookRecoveryAction = options.recoveryAction;
      mutated = true;
    }
    if (status === "succeeded" || status === "skipped") {
      if (entry.postEndHookError !== undefined) {
        entry.postEndHookError = undefined;
        mutated = true;
      }
      if (entry.postEndHookFailedAt !== undefined) {
        entry.postEndHookFailedAt = undefined;
        mutated = true;
      }
      if (entry.postEndHookNextRetryAt !== undefined) {
        entry.postEndHookNextRetryAt = undefined;
        mutated = true;
      }
      if (entry.postEndHookRecoveryAction !== undefined) {
        entry.postEndHookRecoveryAction = undefined;
        mutated = true;
      }
    }
    return mutated;
  };

  const listPendingCompletionRunsForSession = (sessionKey: string): SubagentRunRecord[] => {
    const key = sessionKey.trim();
    if (!key) {
      return [];
    }
    const out: SubagentRunRecord[] = [];
    for (const entry of params.runs.values()) {
      if (entry.childSessionKey !== key) {
        continue;
      }
      if (entry.expectsCompletionMessage !== true) {
        continue;
      }
      if (typeof entry.endedAt !== "number") {
        continue;
      }
      if (typeof entry.cleanupCompletedAt === "number") {
        continue;
      }
      out.push(entry);
    }
    return out;
  };

  const refreshFrozenResultFromSession = async (sessionKey: string): Promise<boolean> => {
    const candidates = listPendingCompletionRunsForSession(sessionKey);
    if (candidates.length === 0) {
      return false;
    }

    let captured: string | undefined;
    try {
      captured = await captureSubagentCompletionReply(sessionKey);
    } catch {
      return false;
    }
    const trimmed = captured?.trim();
    if (!trimmed || isSilentReplyText(trimmed, SILENT_REPLY_TOKEN)) {
      return false;
    }

    const nextFrozen = capFrozenResultText(trimmed);
    const capturedAt = Date.now();
    let changed = false;
    for (const entry of candidates) {
      if (entry.frozenResultText === nextFrozen) {
        continue;
      }
      entry.frozenResultText = nextFrozen;
      entry.frozenResultCapturedAt = capturedAt;
      changed = true;
    }
    if (changed) {
      params.persist();
    }
    return changed;
  };

  const emitCompletionEndedHookIfNeeded = async (
    entry: SubagentRunRecord,
    reason: SubagentLifecycleEndedReason,
  ) => {
    if (entry.expectsCompletionMessage !== true) {
      return;
    }
    if (
      !params.shouldEmitEndedHookForRun({
        entry,
        reason,
      })
    ) {
      if (setPostEndHookStatus(entry, "skipped")) {
        params.persist();
      }
      return;
    }
    if (setPostEndHookStatus(entry, "pending")) {
      params.persist();
    }
    try {
      await params.emitSubagentEndedHookForRun({
        entry,
        reason,
        sendFarewell: true,
      });
      if (setPostEndHookStatus(entry, "succeeded")) {
        params.persist();
      }
    } catch (err) {
      const failedAt = Date.now();
      if (
        setPostEndHookStatus(entry, "failed", {
          error: formatErrorMessage(err),
          failedAt,
          nextRetryAt: failedAt + MIN_ANNOUNCE_RETRY_DELAY_MS,
          recoveryAction: "retry_on_resume",
        })
      ) {
        params.persist();
      }
      throw err;
    }
  };

  const finalizeResumedAnnounceGiveUp = async (giveUpParams: {
    runId: string;
    entry: SubagentRunRecord;
    reason: "retry-limit" | "expiry";
  }) => {
    safeSetSubagentTaskDeliveryStatus({
      runId: giveUpParams.runId,
      childSessionKey: giveUpParams.entry.childSessionKey,
      deliveryStatus: "failed",
    });
    giveUpParams.entry.wakeOnDescendantSettle = undefined;
    giveUpParams.entry.fallbackFrozenResultText = undefined;
    giveUpParams.entry.fallbackFrozenResultCapturedAt = undefined;
    const shouldDeleteAttachments =
      giveUpParams.entry.cleanup === "delete" || !giveUpParams.entry.retainAttachmentsOnKeep;
    if (shouldDeleteAttachments) {
      await safeRemoveAttachmentsDir(giveUpParams.entry);
    }
    const completionReason = resolveCleanupCompletionReason(giveUpParams.entry);
    logAnnounceGiveUp(giveUpParams.entry, giveUpParams.reason);
    // Retry-limit / expiry give-up should not leave cleanup stuck behind the
    // best-effort ended hook. Mark the run cleaned first, then fire the hook.
    completeCleanupBookkeeping({
      runId: giveUpParams.runId,
      entry: giveUpParams.entry,
      cleanup: giveUpParams.entry.cleanup,
      completedAt: Date.now(),
    });
    await emitCompletionEndedHookIfNeeded(giveUpParams.entry, completionReason);
  };

  const beginSubagentCleanup = (runId: string) => {
    const entry = params.runs.get(runId);
    if (!entry) {
      return false;
    }
    if (entry.cleanupCompletedAt || entry.cleanupHandled) {
      return false;
    }
    entry.cleanupHandled = true;
    params.persist();
    return true;
  };

  const retryDeferredCompletedAnnounces = (excludeRunId?: string) => {
    const now = Date.now();
    for (const [runId, entry] of params.runs.entries()) {
      if (excludeRunId && runId === excludeRunId) {
        continue;
      }
      if (typeof entry.endedAt !== "number") {
        continue;
      }
      if (entry.cleanupCompletedAt || entry.cleanupHandled) {
        continue;
      }
      if (params.suppressAnnounceForSteerRestart(entry)) {
        continue;
      }
      const endedAgo = now - (entry.endedAt ?? now);
      if (entry.expectsCompletionMessage !== true && endedAgo > ANNOUNCE_EXPIRY_MS) {
        if (!beginSubagentCleanup(runId)) {
          continue;
        }
        void finalizeResumedAnnounceGiveUp({
          runId,
          entry,
          reason: "expiry",
        }).catch((error) => {
          defaultRuntime.log(
            `[warn] Subagent expiry finalize failed during deferred retry for run ${runId}: ${String(error)}`,
          );
          const current = params.runs.get(runId);
          if (!current || current.cleanupCompletedAt) {
            return;
          }
          current.cleanupHandled = false;
          params.persist();
        });
        continue;
      }
      params.resumedRuns.delete(runId);
      params.resumeSubagentRun(runId);
    }
  };

  const completeCleanupBookkeeping = (cleanupParams: {
    runId: string;
    entry: SubagentRunRecord;
    cleanup: "delete" | "keep";
    completedAt: number;
  }) => {
    if (cleanupParams.cleanup === "delete") {
      params.clearPendingLifecycleError(cleanupParams.runId);
      void params.notifyContextEngineSubagentEnded({
        childSessionKey: cleanupParams.entry.childSessionKey,
        reason: "deleted",
        workspaceDir: cleanupParams.entry.workspaceDir,
      });
      params.runs.delete(cleanupParams.runId);
      params.persist();
      retryDeferredCompletedAnnounces(cleanupParams.runId);
      return;
    }
    void params.notifyContextEngineSubagentEnded({
      childSessionKey: cleanupParams.entry.childSessionKey,
      reason: "completed",
      workspaceDir: cleanupParams.entry.workspaceDir,
    });
    cleanupParams.entry.cleanupCompletedAt = cleanupParams.completedAt;
    params.persist();
    retryDeferredCompletedAnnounces(cleanupParams.runId);
  };

  const finalizeSubagentCleanup = async (
    runId: string,
    cleanup: "delete" | "keep",
    didAnnounce: boolean,
    options?: {
      skipAnnounce?: boolean;
    },
  ) => {
    const entry = params.runs.get(runId);
    if (!entry) {
      return;
    }
    if (didAnnounce) {
      if (!options?.skipAnnounce) {
        entry.completionAnnouncedAt = Date.now();
        params.persist();
      }
      safeSetSubagentTaskDeliveryStatus({
        runId,
        childSessionKey: entry.childSessionKey,
        deliveryStatus: "delivered",
      });
      entry.wakeOnDescendantSettle = undefined;
      entry.fallbackFrozenResultText = undefined;
      entry.fallbackFrozenResultCapturedAt = undefined;
      const completionReason = resolveCleanupCompletionReason(entry);
      await emitCompletionEndedHookIfNeeded(entry, completionReason);
      const shouldDeleteAttachments = cleanup === "delete" || !entry.retainAttachmentsOnKeep;
      if (shouldDeleteAttachments) {
        await safeRemoveAttachmentsDir(entry);
      }
      const cleanupCompletedAt = Date.now();
      await persistCleanupTombstone({
        entry,
        cleanup,
        cleanupCompletedAt,
        recoveryStatus: "not-needed",
      });
      if (cleanup === "delete") {
        entry.frozenResultText = undefined;
        entry.frozenResultCapturedAt = undefined;
      }
      completeCleanupBookkeeping({
        runId,
        entry,
        cleanup,
        completedAt: cleanupCompletedAt,
      });
      return;
    }

    const now = Date.now();
    if (isParentInboxAuthoritativeEnabled()) {
      try {
        const recovered = await readParentInboxTerminalPayloadForRun(entry);
        if (recovered) {
          entry.completionAnnouncedAt = now;
          entry.completionSignalStatus = "delivered";
          entry.completionSignalPath = "external-delivery";
          entry.completionSignalAt = now;
          params.persist();
          safeSetSubagentTaskDeliveryStatus({
            runId,
            childSessionKey: entry.childSessionKey,
            deliveryStatus: "delivered",
          });
          entry.wakeOnDescendantSettle = undefined;
          entry.fallbackFrozenResultText = undefined;
          entry.fallbackFrozenResultCapturedAt = undefined;
          const completionReason = resolveCleanupCompletionReason(entry);
          await emitCompletionEndedHookIfNeeded(entry, completionReason);
          const shouldDeleteAttachments = cleanup === "delete" || !entry.retainAttachmentsOnKeep;
          if (shouldDeleteAttachments) {
            await safeRemoveAttachmentsDir(entry);
          }
          await persistCleanupTombstone({
            entry,
            cleanup,
            cleanupCompletedAt: now,
            recoveryStatus: "recovered",
          });
          if (cleanup === "delete") {
            entry.frozenResultText = undefined;
            entry.frozenResultCapturedAt = undefined;
          }
          completeCleanupBookkeeping({
            runId,
            entry,
            cleanup,
            completedAt: now,
          });
          return;
        }
      } catch (err) {
        params.warn("failed to recover subagent terminal parent inbox item", {
          err,
          runId: entry.runId,
          childSessionKey: entry.childSessionKey,
          requesterSessionKey: entry.requesterSessionKey,
        });
      }
    }

    const deferredDecision = resolveDeferredCleanupDecision({
      entry,
      now,
      activeDescendantRuns: Math.max(0, params.countPendingDescendantRuns(entry.childSessionKey)),
      announceExpiryMs: ANNOUNCE_EXPIRY_MS,
      announceCompletionHardExpiryMs: ANNOUNCE_COMPLETION_HARD_EXPIRY_MS,
      maxAnnounceRetryCount: MAX_ANNOUNCE_RETRY_COUNT,
      deferDescendantDelayMs: MIN_ANNOUNCE_RETRY_DELAY_MS,
      resolveAnnounceRetryDelayMs,
    });

    if (deferredDecision.kind === "defer-descendants") {
      entry.lastAnnounceRetryAt = now;
      entry.wakeOnDescendantSettle = true;
      entry.cleanupHandled = false;
      params.resumedRuns.delete(runId);
      params.persist();
      setTimeout(() => {
        params.resumeSubagentRun(runId);
      }, deferredDecision.delayMs).unref?.();
      return;
    }

    if (deferredDecision.retryCount != null) {
      entry.announceRetryCount = deferredDecision.retryCount;
      entry.lastAnnounceRetryAt = now;
    }

    if (deferredDecision.kind === "give-up") {
      safeSetSubagentTaskDeliveryStatus({
        runId,
        childSessionKey: entry.childSessionKey,
        deliveryStatus: "failed",
      });
      entry.wakeOnDescendantSettle = undefined;
      entry.fallbackFrozenResultText = undefined;
      entry.fallbackFrozenResultCapturedAt = undefined;
      const shouldDeleteAttachments = cleanup === "delete" || !entry.retainAttachmentsOnKeep;
      if (shouldDeleteAttachments) {
        await safeRemoveAttachmentsDir(entry);
      }
      const completionReason = resolveCleanupCompletionReason(entry);
      logAnnounceGiveUp(entry, deferredDecision.reason);
      await persistCleanupTombstone({
        entry,
        cleanup,
        cleanupCompletedAt: now,
        recoveryStatus: "failed",
      });
      // Giving up on announce delivery is terminal for cleanup even if the
      // best-effort hook is still resolving.
      completeCleanupBookkeeping({
        runId,
        entry,
        cleanup,
        completedAt: now,
      });
      await emitCompletionEndedHookIfNeeded(entry, completionReason);
      return;
    }

    entry.cleanupHandled = false;
    params.resumedRuns.delete(runId);
    params.persist();
    if (deferredDecision.resumeDelayMs == null) {
      return;
    }
    setTimeout(() => {
      params.resumeSubagentRun(runId);
    }, deferredDecision.resumeDelayMs).unref?.();
  };

  const startSubagentAnnounceCleanupFlow = (runId: string, entry: SubagentRunRecord): boolean => {
    if (typeof entry.completionAnnouncedAt === "number") {
      if (!beginSubagentCleanup(runId)) {
        return false;
      }
      void finalizeSubagentCleanup(runId, entry.cleanup, true, {
        skipAnnounce: true,
      }).catch((err) => {
        defaultRuntime.log(`[warn] subagent cleanup finalize failed (${runId}): ${String(err)}`);
        const current = params.runs.get(runId);
        if (!current || current.cleanupCompletedAt) {
          return;
        }
        current.cleanupHandled = false;
        params.persist();
      });
      return true;
    }
    if (!beginSubagentCleanup(runId)) {
      return false;
    }
    const requesterOrigin = normalizeDeliveryContext(entry.requesterOrigin);
    const finalizeAnnounceCleanup = (didAnnounce: boolean) => {
      void finalizeSubagentCleanup(runId, entry.cleanup, didAnnounce).catch((err) => {
        defaultRuntime.log(`[warn] subagent cleanup finalize failed (${runId}): ${String(err)}`);
        const current = params.runs.get(runId);
        if (!current || current.cleanupCompletedAt) {
          return;
        }
        current.cleanupHandled = false;
        params.persist();
      });
    };
    const recordDeliveryResult = (result: SubagentAnnounceDeliveryResult) => {
      if (recordAnnounceDeliveryResult(entry, result)) {
        params.persist();
      }
    };

    emitSubagentTerminalOrderDiagnostic({
      entry,
      phase: "announce-attempt",
    });

    void params
      .runSubagentAnnounceFlow({
        childSessionKey: entry.childSessionKey,
        childRunId: entry.runId,
        requesterSessionKey: entry.requesterSessionKey,
        requesterOrigin,
        requesterDisplayKey: entry.requesterDisplayKey,
        task: entry.task,
        timeoutMs: params.subagentAnnounceTimeoutMs,
        cleanup: entry.cleanup,
        roundOneReply: entry.frozenResultText ?? undefined,
        fallbackReply: entry.fallbackFrozenResultText ?? undefined,
        waitForCompletion: false,
        startedAt: entry.startedAt,
        endedAt: entry.endedAt,
        label: entry.label,
        outcome: entry.outcome,
        spawnMode: entry.spawnMode,
        expectsCompletionMessage: entry.expectsCompletionMessage,
        wakeOnDescendantSettle: entry.wakeOnDescendantSettle === true,
        onDeliveryResult: recordDeliveryResult,
      })
      .then((didAnnounce) => {
        finalizeAnnounceCleanup(didAnnounce);
      })
      .catch((error) => {
        defaultRuntime.log(
          `[warn] Subagent announce flow failed during cleanup for run ${runId}: ${String(error)}`,
        );
        finalizeAnnounceCleanup(false);
      });
    return true;
  };

  const completeSubagentRun = async (completeParams: {
    runId: string;
    endedAt?: number;
    outcome: SubagentRunOutcome;
    reason: SubagentLifecycleEndedReason;
    sendFarewell?: boolean;
    accountId?: string;
    triggerCleanup: boolean;
  }) => {
    params.clearPendingLifecycleError(completeParams.runId);
    const entry = params.runs.get(completeParams.runId);
    if (!entry) {
      return;
    }

    let mutated = false;
    if (
      completeParams.reason === SUBAGENT_ENDED_REASON_COMPLETE &&
      entry.suppressAnnounceReason === "killed" &&
      (entry.cleanupHandled || typeof entry.cleanupCompletedAt === "number")
    ) {
      entry.suppressAnnounceReason = undefined;
      entry.cleanupHandled = false;
      entry.cleanupCompletedAt = undefined;
      entry.completionAnnouncedAt = undefined;
      entry.terminalDiagnosticEmittedAt = undefined;
      mutated = true;
    }

    const rawEndedAt =
      typeof completeParams.endedAt === "number" ? completeParams.endedAt : Date.now();
    const endedAt =
      typeof entry.startedAt === "number" &&
      Number.isFinite(entry.startedAt) &&
      rawEndedAt < entry.startedAt
        ? entry.startedAt
        : rawEndedAt;
    if (entry.endedAt !== endedAt) {
      entry.endedAt = endedAt;
      mutated = true;
    }
    if (!runOutcomesEqual(entry.outcome, completeParams.outcome)) {
      entry.outcome = completeParams.outcome;
      mutated = true;
    }
    if (entry.endedReason !== completeParams.reason) {
      entry.endedReason = completeParams.reason;
      mutated = true;
    }
    if (normalizeTerminalSubagentRunState(entry)) {
      mutated = true;
    }

    if (await freezeRunResultAtCompletion(entry)) {
      mutated = true;
    }
    if (persistCompletionSignalState(entry)) {
      mutated = true;
    }

    if (mutated) {
      params.persist();
    }
    safeFinalizeSubagentTaskRun({
      entry,
      outcome: completeParams.outcome,
    });

    let durableSessionTimingPersisted = true;
    try {
      await persistSubagentSessionTiming(entry);
    } catch (err) {
      durableSessionTimingPersisted = false;
      params.warn("failed to persist subagent session timing", {
        err,
        runId: entry.runId,
        childSessionKey: entry.childSessionKey,
      });
    }
    emitSubagentTerminalOrderDiagnostic({
      entry,
      phase: "durable-commit",
      durableSessionTimingPersisted,
    });
    if (emitSubagentTerminalDiagnosticOnce(entry)) {
      params.persist();
    }
    if (shouldWriteParentInboxProjection()) {
      try {
        await shadowWriteParentInboxTerminalEvent(entry);
      } catch (err) {
        params.warn("failed to write subagent terminal parent inbox item", {
          err,
          runId: entry.runId,
          childSessionKey: entry.childSessionKey,
          requesterSessionKey: entry.requesterSessionKey,
        });
      }
    }

    const suppressedForSteerRestart = params.suppressAnnounceForSteerRestart(entry);
    if (mutated && !suppressedForSteerRestart) {
      emitSessionLifecycleEvent({
        sessionKey: entry.childSessionKey,
        reason: "subagent-status",
        parentSessionKey: entry.requesterSessionKey,
        label: entry.label,
      });
    }
    const shouldEmitEndedHook =
      !suppressedForSteerRestart &&
      params.shouldEmitEndedHookForRun({
        entry,
        reason: completeParams.reason,
      });
    const shouldDeferEndedHook =
      shouldEmitEndedHook &&
      completeParams.triggerCleanup &&
      entry.expectsCompletionMessage === true &&
      !suppressedForSteerRestart;
    if (!shouldDeferEndedHook && shouldEmitEndedHook) {
      if (setPostEndHookStatus(entry, "pending")) {
        params.persist();
      }
      try {
        await params.emitSubagentEndedHookForRun({
          entry,
          reason: completeParams.reason,
          sendFarewell: completeParams.sendFarewell,
          accountId: completeParams.accountId,
        });
        if (setPostEndHookStatus(entry, "succeeded")) {
          params.persist();
        }
      } catch (err) {
        const failedAt = Date.now();
        if (
          setPostEndHookStatus(entry, "failed", {
            error: formatErrorMessage(err),
            failedAt,
            nextRetryAt: failedAt + MIN_ANNOUNCE_RETRY_DELAY_MS,
            recoveryAction: "retry_on_resume",
          })
        ) {
          params.persist();
        }
        throw err;
      }
    } else if (!shouldEmitEndedHook && entry.expectsCompletionMessage === true) {
      if (setPostEndHookStatus(entry, "skipped")) {
        params.persist();
      }
    }

    if (!completeParams.triggerCleanup || suppressedForSteerRestart) {
      return;
    }

    await (params.cleanupBrowserSessionsForLifecycleEnd ?? cleanupBrowserSessionsForLifecycleEnd)({
      sessionKeys: [entry.childSessionKey],
      onWarn: (msg) => params.warn(msg, { runId: entry.runId }),
    });

    startSubagentAnnounceCleanupFlow(completeParams.runId, entry);
  };

  return {
    completeCleanupBookkeeping,
    completeSubagentRun,
    finalizeResumedAnnounceGiveUp,
    refreshFrozenResultFromSession,
    startSubagentAnnounceCleanupFlow,
  };
}
