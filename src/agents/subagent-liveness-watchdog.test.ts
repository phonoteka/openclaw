import { describe, expect, it } from "vitest";
import {
  applySubagentLivenessWatchdogAction,
  buildOpenClawSubagentSupervisorInputs,
  createEmptySubagentLivenessWatchdogState,
  planSubagentLivenessWatchdogActions,
  resolveSubagentLivenessWatchdogPolicy,
} from "./subagent-liveness-watchdog.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

const NOW = Date.parse("2026-04-14T10:00:00.000Z");

function makeRun(overrides: Partial<SubagentRunRecord> = {}): SubagentRunRecord {
  return {
    runId: "run-1",
    childSessionKey: "agent:worker:subagent:child-1",
    requesterSessionKey: "agent:main:telegram:topic:1",
    controllerSessionKey: "agent:main:telegram:topic:1",
    requesterDisplayKey: "topic:1",
    task: "do useful work",
    cleanup: "keep",
    createdAt: NOW - 1_000,
    ...overrides,
  };
}

describe("subagent liveness watchdog", () => {
  it("is opt-in by default", () => {
    const actions = planSubagentLivenessWatchdogActions({
      runs: [makeRun({ createdAt: NOW - 60 * 60_000 })],
      now: NOW,
    });

    expect(actions).toEqual([]);
  });

  it("allows the generic supervisor env flag to enable the policy", () => {
    const old = process.env.OPENCLAW_SUBAGENT_SUPERVISOR;
    process.env.OPENCLAW_SUBAGENT_SUPERVISOR = "1";
    try {
      expect(resolveSubagentLivenessWatchdogPolicy().enabled).toBe(true);
    } finally {
      if (old === undefined) {
        delete process.env.OPENCLAW_SUBAGENT_SUPERVISOR;
      } else {
        process.env.OPENCLAW_SUBAGENT_SUPERVISOR = old;
      }
    }
  });

  it("plans one soft prompt for stale active runs", () => {
    const actions = planSubagentLivenessWatchdogActions({
      runs: [makeRun({ createdAt: NOW - 16 * 60_000 })],
      policy: { enabled: true },
      now: NOW,
    });

    expect(actions).toMatchObject([
      {
        kind: "soft_prompt_child",
        reason: "active_run_soft_timeout",
        runId: "run-1",
        childSessionKey: "agent:worker:subagent:child-1",
      },
    ]);
  });

  it("does not repeat a soft prompt once recorded", () => {
    const state = applySubagentLivenessWatchdogAction(
      createEmptySubagentLivenessWatchdogState(),
      {
        kind: "soft_prompt_child",
        reason: "active_run_soft_timeout",
        runId: "run-1",
        childSessionKey: "agent:worker:subagent:child-1",
        ageMs: 16 * 60_000,
      },
      NOW - 5 * 60_000,
    );

    const actions = planSubagentLivenessWatchdogActions({
      runs: [makeRun({ createdAt: NOW - 20 * 60_000 })],
      state,
      policy: { enabled: true },
      now: NOW,
    });

    expect(actions).toEqual([]);
  });

  it("plans a hard abort after the soft prompt grace period", () => {
    const state = applySubagentLivenessWatchdogAction(
      createEmptySubagentLivenessWatchdogState(),
      {
        kind: "soft_prompt_child",
        reason: "active_run_soft_timeout",
        runId: "run-1",
        childSessionKey: "agent:worker:subagent:child-1",
        ageMs: 16 * 60_000,
      },
      NOW - 16 * 60_000,
    );

    const actions = planSubagentLivenessWatchdogActions({
      runs: [makeRun({ createdAt: NOW - 40 * 60_000 })],
      state,
      policy: { enabled: true },
      now: NOW,
    });

    expect(actions).toMatchObject([
      {
        kind: "hard_abort_child",
        reason: "active_run_hard_timeout",
        runId: "run-1",
      },
    ]);
  });

  it("escalates instead of aborting after the per-run abort cap", () => {
    const state = createEmptySubagentLivenessWatchdogState();
    state.runs["run-1"] = {
      softPromptedAt: NOW - 16 * 60_000,
      abortCycles: 2,
    };

    const actions = planSubagentLivenessWatchdogActions({
      runs: [makeRun({ createdAt: NOW - 40 * 60_000 })],
      state,
      policy: { enabled: true, maxAbortCyclesPerRun: 2 },
      now: NOW,
    });

    expect(actions).toMatchObject([
      {
        kind: "escalate_controller",
        reason: "active_run_abort_cap_reached",
        controllerSessionKey: "agent:main:telegram:topic:1",
      },
    ]);
  });

  it("uses provider annotations for ended runs that still need parent follow-up", () => {
    const actions = planSubagentLivenessWatchdogActions({
      runs: [
        makeRun({
          endedAt: NOW - 60_000,
          outcome: { status: "ok" },
        }),
      ],
      annotationsByRunId: {
        "run-1": {
          providerId: "proof-loop",
          subjectId: "task-1",
          requiresParentFollowup: true,
          controllerNudgeText: "collect this child result",
        },
      },
      policy: { enabled: true },
      now: NOW,
    });

    expect(actions).toMatchObject([
      {
        kind: "nudge_controller",
        reason: "ended_run_needs_parent_followup",
        providerId: "proof-loop",
        subjectId: "task-1",
        message: "collect this child result",
      },
    ]);
  });

  it("records annotated active orphans after the orphan timeout", () => {
    const actions = planSubagentLivenessWatchdogActions({
      runs: [makeRun({ createdAt: NOW - 61 * 60_000 })],
      annotationsByRunId: {
        "run-1": {
          providerId: "proof-loop",
          subjectId: "task-1",
          orphan: true,
        },
      },
      policy: { enabled: true },
      now: NOW,
    });

    expect(actions).toMatchObject([
      {
        kind: "record_orphan",
        reason: "active_run_orphan",
        providerId: "proof-loop",
        subjectId: "task-1",
      },
    ]);
  });

  it("dedupes stale rows by child session and only inspects the latest run", () => {
    const actions = planSubagentLivenessWatchdogActions({
      runs: [
        makeRun({ runId: "old-run", createdAt: NOW - 60 * 60_000 }),
        makeRun({ runId: "new-run", createdAt: NOW - 60_000 }),
      ],
      policy: { enabled: true },
      now: NOW,
    });

    expect(actions).toEqual([]);
  });

  it("classifies spawnedBy session rows even when registry runs are empty", () => {
    const inputs = buildOpenClawSubagentSupervisorInputs({
      registryRuns: [],
      sessions: {
        "agent:main:subagent:diagnostic": {
          sessionId: "sess-child",
          updatedAt: NOW - 20 * 60_000,
          startedAt: NOW - 20 * 60_000,
          status: "running",
          spawnedBy: "agent:main:main",
        },
      },
      now: NOW,
    });

    const actions = planSubagentLivenessWatchdogActions({
      runs: inputs.runs,
      annotationsByRunId: inputs.annotationsByRunId,
      policy: { enabled: true },
      now: NOW,
    });

    expect(actions).toMatchObject([
      {
        kind: "soft_prompt_child",
        reason: "active_run_soft_timeout",
        runId: "session:agent:main:subagent:diagnostic",
        childSessionKey: "agent:main:subagent:diagnostic",
        controllerSessionKey: "agent:main:main",
        providerId: "session-store",
        subjectId: "agent:main:subagent:diagnostic",
      },
    ]);
  });

  it("does not resurrect stale session-store-only children as active runs", () => {
    const inputs = buildOpenClawSubagentSupervisorInputs({
      registryRuns: [],
      sessions: {
        "agent:main:subagent:ghost": {
          sessionId: "sess-ghost",
          updatedAt: NOW - 48 * 60 * 60_000,
          startedAt: NOW - 48 * 60 * 60_000,
          spawnedBy: "agent:main:main",
        },
      },
      policy: { sessionFallbackMaxAgeSeconds: 6 * 60 * 60 },
      now: NOW,
    });

    expect(inputs.runs).toEqual([]);
    expect(inputs.annotationsByRunId).not.toHaveProperty("session:agent:main:subagent:ghost");
  });

  it("keeps recent session-store fallback rows eligible for watchdog planning", () => {
    const inputs = buildOpenClawSubagentSupervisorInputs({
      registryRuns: [],
      sessions: {
        "agent:main:subagent:recent": {
          sessionId: "sess-recent",
          updatedAt: NOW - 20 * 60_000,
          startedAt: NOW - 20 * 60_000,
          spawnedBy: "agent:main:main",
        },
      },
      policy: { sessionFallbackMaxAgeSeconds: 6 * 60 * 60 },
      now: NOW,
    });

    const actions = planSubagentLivenessWatchdogActions({
      runs: inputs.runs,
      annotationsByRunId: inputs.annotationsByRunId,
      policy: { enabled: true },
      now: NOW,
    });

    expect(actions).toMatchObject([
      {
        kind: "soft_prompt_child",
        runId: "session:agent:main:subagent:recent",
        providerId: "session-store",
      },
    ]);
  });

  it("can report visible active children with an explicit wait action", () => {
    const actions = planSubagentLivenessWatchdogActions({
      runs: [makeRun({ createdAt: NOW - 60_000 })],
      policy: { enabled: true },
      includeWaitActions: true,
      now: NOW,
    });

    expect(actions).toMatchObject([
      {
        kind: "wait_child",
        reason: "active_run_waiting",
        runId: "run-1",
        childSessionKey: "agent:worker:subagent:child-1",
      },
    ]);
  });

  it("nudges the controller for stale spawned child lock observations before hard abort", () => {
    const actions = planSubagentLivenessWatchdogActions({
      runs: [makeRun({ createdAt: NOW - 5 * 60_000 })],
      annotationsByRunId: {
        "run-1": {
          providerId: "session-store",
          subjectId: "agent:worker:subagent:child-1",
          lock: {
            state: "stale",
            lockPath: "/tmp/child.jsonl.lock",
            ageMs: 20 * 60_000,
            staleReasons: ["dead-pid"],
          },
          controllerNudgeText: "stale lock needs reconciliation",
        },
      },
      policy: { enabled: true },
      now: NOW,
    });

    expect(actions).toMatchObject([
      {
        kind: "nudge_controller",
        reason: "active_run_stale_lock",
        message: "stale lock needs reconciliation",
        childSessionKey: "agent:worker:subagent:child-1",
      },
    ]);
  });

  it("plans terminal reconciliation when a tombstone observes terminal state for an active-looking child", () => {
    const actions = planSubagentLivenessWatchdogActions({
      runs: [makeRun({ createdAt: NOW - 5 * 60_000 })],
      annotationsByRunId: {
        "run-1": {
          providerId: "terminal-tombstone",
          subjectId: "run-1",
          operationalState: "terminal",
          terminal: {
            source: "terminal-tombstone",
            status: "completed",
            observedAt: NOW - 30_000,
          },
        },
      },
      policy: { enabled: true },
      now: NOW,
    });

    expect(actions).toMatchObject([
      {
        kind: "reconcile_terminal",
        reason: "terminal_observation_requires_reconcile",
        providerId: "terminal-tombstone",
        subjectId: "run-1",
      },
    ]);
  });
});
