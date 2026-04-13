export type SubagentDeliveryPath = "queued" | "steered" | "direct" | "none";

export type SubagentAnnounceQueueOutcome = "steered" | "queued" | "none" | "dropped";

export type SubagentAnnounceDeliveryResult = {
  delivered: boolean;
  path: SubagentDeliveryPath;
  error?: string;
  phases?: SubagentAnnounceDispatchPhaseResult[];
};

export type SubagentAnnounceDispatchPhase = "queue-primary" | "direct-primary" | "queue-fallback";

export type SubagentAnnounceDispatchPhaseResult = {
  phase: SubagentAnnounceDispatchPhase;
  delivered: boolean;
  path: SubagentDeliveryPath;
  queueOutcome?: SubagentAnnounceQueueOutcome;
  error?: string;
};

export function mapQueueOutcomeToDeliveryResult(
  outcome: SubagentAnnounceQueueOutcome,
): SubagentAnnounceDeliveryResult {
  if (outcome === "steered") {
    return {
      delivered: true,
      path: "steered",
    };
  }
  if (outcome === "queued") {
    return {
      delivered: true,
      path: "queued",
    };
  }
  return {
    delivered: false,
    path: "none",
  };
}

/**
 * Execute completion/forwarding delivery for a subagent completion event.
 *
 * @precondition params.queue and params.direct are callable delivery strategies.
 * @postcondition non-completion paths keep queue-first and direct fallback.
 * @postcondition completion paths also use queue-first first to prefer durable queue/steer delivery.
 * @postcondition result.phases contains every delivery phase attempted before returning.
 * @mutates none
 * @throws none
 */
export async function runSubagentAnnounceDispatch(params: {
  expectsCompletionMessage: boolean;
  signal?: AbortSignal;
  queue: () => Promise<SubagentAnnounceQueueOutcome>;
  direct: () => Promise<SubagentAnnounceDeliveryResult>;
}): Promise<SubagentAnnounceDeliveryResult> {
  const phases: SubagentAnnounceDispatchPhaseResult[] = [];
  const appendPhase = (
    phase: SubagentAnnounceDispatchPhase,
    result: SubagentAnnounceDeliveryResult,
    queueOutcome?: SubagentAnnounceQueueOutcome,
  ) => {
    const phaseResult: SubagentAnnounceDispatchPhaseResult = {
      phase,
      delivered: result.delivered,
      path: result.path,
      error: result.error,
    };
    if (queueOutcome !== undefined) {
      phaseResult.queueOutcome = queueOutcome;
    }
    phases.push(phaseResult);
  };
  const withPhases = (result: SubagentAnnounceDeliveryResult): SubagentAnnounceDeliveryResult => ({
    ...result,
    phases,
  });

  if (params.signal?.aborted) {
    return withPhases({
      delivered: false,
      path: "none",
    });
  }

  if (!params.expectsCompletionMessage) {
    const primaryQueueOutcome = await params.queue();
    const primaryQueue = mapQueueOutcomeToDeliveryResult(primaryQueueOutcome);
    appendPhase("queue-primary", primaryQueue, primaryQueueOutcome);
    if (primaryQueue.delivered) {
      return withPhases(primaryQueue);
    }
    if (primaryQueueOutcome === "dropped") {
      return withPhases(primaryQueue);
    }

    const primaryDirect = await params.direct();
    appendPhase("direct-primary", primaryDirect);
    return withPhases(primaryDirect);
  }

  const primaryQueueOutcome = await params.queue();
  const primaryQueue = mapQueueOutcomeToDeliveryResult(primaryQueueOutcome);
  appendPhase("queue-primary", primaryQueue, primaryQueueOutcome);
  if (primaryQueue.delivered) {
    return withPhases(primaryQueue);
  }
  if (primaryQueueOutcome === "dropped") {
    return withPhases(primaryQueue);
  }

  if (params.signal?.aborted) {
    return withPhases(primaryQueue);
  }

  const primaryDirect = await params.direct();
  appendPhase("direct-primary", primaryDirect);
  if (primaryDirect.delivered) {
    return withPhases(primaryDirect);
  }
  return withPhases(primaryDirect);
}
