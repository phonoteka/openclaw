import { describe, expect, it } from "vitest";
import {
  onDiagnosticEvent,
  resetDiagnosticEventsForTest,
} from "../../../infra/diagnostic-events.js";
import {
  evaluatePromptBudgetPreflight,
  emitPromptBudgetPreflightDiagnostic,
} from "./prompt-preflight-budget.js";

describe("prompt preflight budget diagnostics", () => {
  it("emits observe diagnostic before model attempt without blocking it", () => {
    const previousMode = process.env.OPENCLAW_PROMPT_VIEW_MODE;
    process.env.OPENCLAW_PROMPT_VIEW_MODE = "observe";
    resetDiagnosticEventsForTest();
    const order: string[] = [];
    const events: Array<Record<string, unknown>> = [];
    const stop = onDiagnosticEvent((event) => {
      if (event.type === "prompt.budget") {
        order.push("diagnostic");
        events.push(event as unknown as Record<string, unknown>);
      }
    });

    try {
      emitPromptBudgetPreflightDiagnostic({
        runId: "run-prompt-budget",
        sessionId: "session-prompt-budget",
        sessionKey: "agent:main:main",
        provider: "openai",
        modelId: "gpt-test",
        modelApi: "responses",
        messageCount: 12,
        promptChars: 120_000,
        systemPromptChars: 8_000,
        contextWindowTokens: 100_000,
        reserveTokens: 8_000,
        estimatedPromptTokens: 125_000,
        promptBudgetBeforeReserve: 92_000,
        overflowTokens: 33_000,
        toolResultReducibleChars: 50_000,
        effectiveReserveTokens: 8_000,
        route: "compact_then_truncate",
        shouldCompact: true,
      });
      order.push("model-attempt");

      expect(order).toEqual(["diagnostic", "model-attempt"]);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "prompt.budget",
        mode: "observe",
        action: "report",
        runId: "run-prompt-budget",
        sessionId: "session-prompt-budget",
        sessionKey: "agent:main:main",
        provider: "openai",
        modelId: "gpt-test",
        modelApi: "responses",
        estimatedPromptTokens: 125_000,
        contextWindowTokens: 100_000,
        promptBudgetBeforeReserve: 92_000,
        overflowTokens: 33_000,
        reductionStatus: "would_compact",
        route: "compact_then_truncate",
        wouldBlock: false,
      });
    } finally {
      stop();
      resetDiagnosticEventsForTest();
      if (previousMode === undefined) {
        delete process.env.OPENCLAW_PROMPT_VIEW_MODE;
      } else {
        process.env.OPENCLAW_PROMPT_VIEW_MODE = previousMode;
      }
    }
  });

  it("rejects known-overflow enforce fixture before provider boundary", () => {
    const previousMode = process.env.OPENCLAW_PROMPT_VIEW_MODE;
    process.env.OPENCLAW_PROMPT_VIEW_MODE = "enforce";
    resetDiagnosticEventsForTest();
    const events: Array<Record<string, unknown>> = [];
    const stop = onDiagnosticEvent((event) => {
      if (event.type === "prompt.budget") {
        events.push(event as unknown as Record<string, unknown>);
      }
    });
    let providerCallCount = 0;

    try {
      const decision = evaluatePromptBudgetPreflight({
        runId: "run-prompt-budget-enforce",
        sessionId: "session-prompt-budget-enforce",
        sessionKey: "agent:main:main",
        provider: "openai",
        modelId: "gpt-test",
        modelApi: "responses",
        messageCount: 2,
        promptChars: 900_000,
        systemPromptChars: 12_000,
        contextWindowTokens: 100_000,
        reserveTokens: 8_000,
        estimatedPromptTokens: 260_000,
        promptBudgetBeforeReserve: 92_000,
        overflowTokens: 168_000,
        toolResultReducibleChars: 0,
        effectiveReserveTokens: 8_000,
        route: "compact_only",
        shouldCompact: false,
      });
      if (decision.action === "allow") {
        providerCallCount += 1;
      }

      expect(providerCallCount).toBe(0);
      expect(decision).toMatchObject({
        action: "reject",
        reason: {
          code: "prompt_overflow_no_valid_reduction",
          overflowTokens: 168_000,
          route: "compact_only",
        },
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "prompt.budget",
        mode: "enforce",
        action: "reject",
        reductionStatus: "no_valid_reduction",
        wouldBlock: true,
        rejectionReason: {
          code: "prompt_overflow_no_valid_reduction",
          overflowTokens: 168_000,
        },
      });
    } finally {
      stop();
      resetDiagnosticEventsForTest();
      if (previousMode === undefined) {
        delete process.env.OPENCLAW_PROMPT_VIEW_MODE;
      } else {
        process.env.OPENCLAW_PROMPT_VIEW_MODE = previousMode;
      }
    }
  });
});
