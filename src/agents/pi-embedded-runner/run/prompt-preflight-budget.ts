import { emitDiagnosticEvent } from "../../../infra/diagnostic-events.js";
import type { PreemptiveCompactionRoute } from "./preemptive-compaction.js";

export const PROMPT_VIEW_MODE_ENV = "OPENCLAW_PROMPT_VIEW_MODE";

export type PromptBudgetPreflightParams = {
  runId: string;
  sessionId: string;
  sessionKey?: string;
  provider: string;
  modelId: string;
  modelApi?: string;
  messageCount: number;
  promptChars: number;
  systemPromptChars: number;
  contextWindowTokens: number;
  reserveTokens: number;
  estimatedPromptTokens: number;
  promptBudgetBeforeReserve: number;
  overflowTokens: number;
  toolResultReducibleChars: number;
  effectiveReserveTokens: number;
  route: PreemptiveCompactionRoute;
  shouldCompact: boolean;
};

export type PromptBudgetPreflightRejectionReason = {
  code: "prompt_overflow_no_valid_reduction";
  message: string;
  overflowTokens: number;
  route: PreemptiveCompactionRoute;
  estimatedPromptTokens: number;
  promptBudgetBeforeReserve: number;
  toolResultReducibleChars: number;
};

export type PromptBudgetPreflightDecision =
  | {
      action: "allow";
      mode: "observe" | "enforce" | "off";
      reductionStatus: "within_budget" | "would_truncate_tool_results" | "would_compact";
      diagnosticEmitted: boolean;
    }
  | {
      action: "reject";
      mode: "enforce";
      reductionStatus: "no_valid_reduction";
      reason: PromptBudgetPreflightRejectionReason;
      diagnosticEmitted: true;
    };

export function isPromptViewObserveMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[PROMPT_VIEW_MODE_ENV]?.trim().toLowerCase() === "observe";
}

export function isPromptViewEnforceMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[PROMPT_VIEW_MODE_ENV]?.trim().toLowerCase() === "enforce";
}

function resolveReductionStatus(params: {
  route: PreemptiveCompactionRoute;
  shouldCompact: boolean;
  overflowTokens: number;
}): "within_budget" | "would_truncate_tool_results" | "would_compact" {
  if (params.overflowTokens <= 0 || params.route === "fits") {
    return "within_budget";
  }
  if (params.shouldCompact) {
    return "would_compact";
  }
  return "would_truncate_tool_results";
}

function hasValidPreflightReduction(params: PromptBudgetPreflightParams): boolean {
  if (params.overflowTokens <= 0 || params.route === "fits") {
    return true;
  }
  if (params.route === "truncate_tool_results_only" && params.toolResultReducibleChars > 0) {
    return true;
  }
  return params.shouldCompact;
}

function buildPromptBudgetRejectionReason(
  params: PromptBudgetPreflightParams,
): PromptBudgetPreflightRejectionReason {
  return {
    code: "prompt_overflow_no_valid_reduction",
    message:
      "Prompt preflight rejected an overflowing prompt before provider call: no valid reduction exists.",
    overflowTokens: params.overflowTokens,
    route: params.route,
    estimatedPromptTokens: params.estimatedPromptTokens,
    promptBudgetBeforeReserve: params.promptBudgetBeforeReserve,
    toolResultReducibleChars: params.toolResultReducibleChars,
  };
}

export function evaluatePromptBudgetPreflight(
  params: PromptBudgetPreflightParams,
): PromptBudgetPreflightDecision {
  const observeMode = isPromptViewObserveMode();
  const enforceMode = isPromptViewEnforceMode();
  const reductionStatus = resolveReductionStatus(params);
  const shouldReject =
    enforceMode && params.overflowTokens > 0 && !hasValidPreflightReduction(params);
  const rejectionReason = shouldReject ? buildPromptBudgetRejectionReason(params) : undefined;

  if (observeMode || enforceMode) {
    emitDiagnosticEvent({
      type: "prompt.budget",
      mode: enforceMode ? "enforce" : "observe",
      action: shouldReject ? "reject" : "report",
      runId: params.runId,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      provider: params.provider,
      modelId: params.modelId,
      modelApi: params.modelApi,
      messageCount: params.messageCount,
      promptChars: params.promptChars,
      systemPromptChars: params.systemPromptChars,
      estimatedPromptTokens: params.estimatedPromptTokens,
      contextWindowTokens: params.contextWindowTokens,
      reserveTokens: params.reserveTokens,
      effectiveReserveTokens: params.effectiveReserveTokens,
      promptBudgetBeforeReserve: params.promptBudgetBeforeReserve,
      overflowTokens: params.overflowTokens,
      toolResultReducibleChars: params.toolResultReducibleChars,
      route: params.route,
      shouldCompact: params.shouldCompact,
      reductionStatus: shouldReject ? "no_valid_reduction" : reductionStatus,
      wouldBlock: shouldReject,
      ...(rejectionReason
        ? {
            rejectionReason: {
              code: rejectionReason.code,
              message: rejectionReason.message,
              overflowTokens: rejectionReason.overflowTokens,
              route: rejectionReason.route,
            },
          }
        : {}),
    });
  }

  if (shouldReject && rejectionReason) {
    return {
      action: "reject",
      mode: "enforce",
      reductionStatus: "no_valid_reduction",
      reason: rejectionReason,
      diagnosticEmitted: true,
    };
  }

  return {
    action: "allow",
    mode: enforceMode ? "enforce" : observeMode ? "observe" : "off",
    reductionStatus,
    diagnosticEmitted: observeMode || enforceMode,
  };
}

export function emitPromptBudgetPreflightDiagnostic(params: PromptBudgetPreflightParams): boolean {
  const decision = evaluatePromptBudgetPreflight(params);
  return decision.mode === "observe" && decision.diagnosticEmitted;
}
