import type { OpenClawConfig } from "../config/types.openclaw.js";

export type DiagnosticSessionState = "idle" | "processing" | "waiting";

type DiagnosticBaseEvent = {
  ts: number;
  seq: number;
};

export type DiagnosticUsageEvent = DiagnosticBaseEvent & {
  type: "model.usage";
  sessionKey?: string;
  sessionId?: string;
  channel?: string;
  provider?: string;
  model?: string;
  usage: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    promptTokens?: number;
    total?: number;
  };
  lastCallUsage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
  context?: {
    limit?: number;
    used?: number;
  };
  costUsd?: number;
  durationMs?: number;
};

export type DiagnosticWebhookReceivedEvent = DiagnosticBaseEvent & {
  type: "webhook.received";
  channel: string;
  updateType?: string;
  chatId?: number | string;
};

export type DiagnosticWebhookProcessedEvent = DiagnosticBaseEvent & {
  type: "webhook.processed";
  channel: string;
  updateType?: string;
  chatId?: number | string;
  durationMs?: number;
};

export type DiagnosticWebhookErrorEvent = DiagnosticBaseEvent & {
  type: "webhook.error";
  channel: string;
  updateType?: string;
  chatId?: number | string;
  error: string;
};

export type DiagnosticMessageQueuedEvent = DiagnosticBaseEvent & {
  type: "message.queued";
  sessionKey?: string;
  sessionId?: string;
  channel?: string;
  source: string;
  queueDepth?: number;
};

export type DiagnosticMessageProcessedEvent = DiagnosticBaseEvent & {
  type: "message.processed";
  channel: string;
  messageId?: number | string;
  chatId?: number | string;
  sessionKey?: string;
  sessionId?: string;
  durationMs?: number;
  outcome: "completed" | "skipped" | "error";
  reason?: string;
  error?: string;
};

export type DiagnosticSessionStateEvent = DiagnosticBaseEvent & {
  type: "session.state";
  sessionKey?: string;
  sessionId?: string;
  parentSessionKey?: string;
  logicalRunId?: string;
  attemptId?: string;
  prevState?: DiagnosticSessionState;
  state: DiagnosticSessionState;
  reason?: string;
  terminal?: boolean;
  queueDepth?: number;
};

export type DiagnosticSessionStuckEvent = DiagnosticBaseEvent & {
  type: "session.stuck";
  sessionKey?: string;
  sessionId?: string;
  state: DiagnosticSessionState;
  ageMs: number;
  queueDepth?: number;
};

export type DiagnosticLaneEnqueueEvent = DiagnosticBaseEvent & {
  type: "queue.lane.enqueue";
  lane: string;
  queueSize: number;
};

export type DiagnosticLaneDequeueEvent = DiagnosticBaseEvent & {
  type: "queue.lane.dequeue";
  lane: string;
  queueSize: number;
  waitMs: number;
};

export type DiagnosticRunAttemptEvent = DiagnosticBaseEvent & {
  type: "run.attempt";
  sessionKey?: string;
  sessionId?: string;
  parentSessionKey?: string;
  logicalRunId?: string;
  attemptId?: string;
  runId: string;
  attempt: number;
};

export type DiagnosticHeartbeatEvent = DiagnosticBaseEvent & {
  type: "diagnostic.heartbeat";
  webhooks: {
    received: number;
    processed: number;
    errors: number;
  };
  active: number;
  waiting: number;
  queued: number;
};

export type DiagnosticToolLoopEvent = DiagnosticBaseEvent & {
  type: "tool.loop";
  sessionKey?: string;
  sessionId?: string;
  toolName: string;
  level: "warning" | "critical";
  action: "warn" | "block";
  detector: "generic_repeat" | "known_poll_no_progress" | "global_circuit_breaker" | "ping_pong";
  count: number;
  message: string;
  pairedToolName?: string;
};

export type DiagnosticCompactionQualityEvent = DiagnosticBaseEvent & {
  type: "compaction.quality";
  mode: "observe" | "enforce";
  action: "report" | "reject";
  reasonCodes: string[];
  messageCount: number;
  toolResultCount: number;
  toolCallCount: number;
  summaryChars: number;
  latestAskPresent: boolean;
  identifiersCount: number;
};

export type DiagnosticToolOutputArtifactShadowEvent = DiagnosticBaseEvent & {
  type: "tool.output.artifact_shadow";
  kind: "text";
  digest: string;
  sizeBytes: number;
  sizeChars: number;
  preview: string;
  artifactPath: string;
  manifestPath: string;
  toolCallId?: string;
  toolName?: string;
  isSynthetic: boolean;
};

export type DiagnosticSubagentTerminalOrderEvent = DiagnosticBaseEvent & {
  type: "subagent.terminal.order";
  phase: "durable-commit" | "announce-attempt";
  childRunId: string;
  parentRunId: string;
  requesterSessionKey: string;
  childSessionKey: string;
  completionSignalStatus?: string;
  terminalStatus?: string;
  endedAt?: number;
  durableSessionTimingPersisted?: boolean;
};

export type DiagnosticSubagentTerminalEvent = DiagnosticBaseEvent & {
  type: "subagent.terminal";
  parentRunId: string;
  subagentRunId: string;
  requesterSessionKey: string;
  childSessionKey: string;
  terminalStatus: "completed" | "failed" | "killed" | "timeout" | "wait-retry-exhausted";
  endedReason:
    | "subagent-complete"
    | "subagent-error"
    | "subagent-killed"
    | "subagent-timeout"
    | "subagent-wait-retry-exhausted";
  endedAt: number;
  outputSummary: string;
  artifactRefs?: string[];
  completionSignalStatus?: string;
  completionSignalPath?: string;
  idempotencyKey: string;
};

export type DiagnosticPromptBudgetEvent = DiagnosticBaseEvent & {
  type: "prompt.budget";
  mode: "observe" | "enforce";
  action: "report" | "reject";
  runId: string;
  sessionId: string;
  sessionKey?: string;
  provider: string;
  modelId: string;
  modelApi?: string;
  messageCount: number;
  promptChars: number;
  systemPromptChars: number;
  estimatedPromptTokens: number;
  contextWindowTokens: number;
  reserveTokens: number;
  effectiveReserveTokens: number;
  promptBudgetBeforeReserve: number;
  overflowTokens: number;
  toolResultReducibleChars: number;
  route: string;
  shouldCompact: boolean;
  reductionStatus:
    | "within_budget"
    | "would_truncate_tool_results"
    | "would_compact"
    | "no_valid_reduction";
  wouldBlock: boolean;
  rejectionReason?: {
    code: string;
    message: string;
    overflowTokens: number;
    route: string;
  };
};

export type DiagnosticEventPayload =
  | DiagnosticUsageEvent
  | DiagnosticWebhookReceivedEvent
  | DiagnosticWebhookProcessedEvent
  | DiagnosticWebhookErrorEvent
  | DiagnosticMessageQueuedEvent
  | DiagnosticMessageProcessedEvent
  | DiagnosticSessionStateEvent
  | DiagnosticSessionStuckEvent
  | DiagnosticLaneEnqueueEvent
  | DiagnosticLaneDequeueEvent
  | DiagnosticRunAttemptEvent
  | DiagnosticHeartbeatEvent
  | DiagnosticToolLoopEvent
  | DiagnosticCompactionQualityEvent
  | DiagnosticToolOutputArtifactShadowEvent
  | DiagnosticSubagentTerminalOrderEvent
  | DiagnosticSubagentTerminalEvent
  | DiagnosticPromptBudgetEvent;

export type DiagnosticEventInput = DiagnosticEventPayload extends infer Event
  ? Event extends DiagnosticEventPayload
    ? Omit<Event, "seq" | "ts">
    : never
  : never;

type DiagnosticEventsGlobalState = {
  seq: number;
  listeners: Set<(evt: DiagnosticEventPayload) => void>;
  dispatchDepth: number;
};

function getDiagnosticEventsState(): DiagnosticEventsGlobalState {
  const globalStore = globalThis as typeof globalThis & {
    __openclawDiagnosticEventsState?: DiagnosticEventsGlobalState;
  };
  if (!globalStore.__openclawDiagnosticEventsState) {
    globalStore.__openclawDiagnosticEventsState = {
      seq: 0,
      listeners: new Set<(evt: DiagnosticEventPayload) => void>(),
      dispatchDepth: 0,
    };
  }
  return globalStore.__openclawDiagnosticEventsState;
}

export function isDiagnosticsEnabled(config?: OpenClawConfig): boolean {
  return config?.diagnostics?.enabled === true;
}

export function emitDiagnosticEvent(event: DiagnosticEventInput) {
  const state = getDiagnosticEventsState();
  if (state.dispatchDepth > 100) {
    console.error(
      `[diagnostic-events] recursion guard tripped at depth=${state.dispatchDepth}, dropping type=${event.type}`,
    );
    return;
  }

  const enriched = {
    ...event,
    seq: (state.seq += 1),
    ts: Date.now(),
  } satisfies DiagnosticEventPayload;
  state.dispatchDepth += 1;
  for (const listener of state.listeners) {
    try {
      listener(enriched);
    } catch (err) {
      const errorMessage =
        err instanceof Error
          ? (err.stack ?? err.message)
          : typeof err === "string"
            ? err
            : String(err);
      console.error(
        `[diagnostic-events] listener error type=${enriched.type} seq=${enriched.seq}: ${errorMessage}`,
      );
      // Ignore listener failures.
    }
  }
  state.dispatchDepth -= 1;
}

export function onDiagnosticEvent(listener: (evt: DiagnosticEventPayload) => void): () => void {
  const state = getDiagnosticEventsState();
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

export function resetDiagnosticEventsForTest(): void {
  const state = getDiagnosticEventsState();
  state.seq = 0;
  state.listeners.clear();
  state.dispatchDepth = 0;
}
