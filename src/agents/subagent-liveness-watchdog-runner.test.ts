import { describe, expect, it, vi } from "vitest";
import { runSubagentLivenessWatchdogOnce } from "./subagent-liveness-watchdog-runner.js";
import {
  buildOpenClawSubagentSupervisorInputs,
  createEmptySubagentLivenessWatchdogState,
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
    createdAt: NOW - 16 * 60_000,
    ...overrides,
  };
}

describe("subagent liveness watchdog runner", () => {
  it("executes stale-run soft prompts and persists watchdog state", async () => {
    const sendSession = vi.fn(async () => {});
    const saveState = vi.fn();

    const result = await runSubagentLivenessWatchdogOnce({
      cfg: { agents: { defaults: { subagents: { watchdog: { enabled: true } } } } },
      deps: {
        now: () => NOW,
        loadRuns: () => [makeRun()],
        loadState: createEmptySubagentLivenessWatchdogState,
        saveState,
        sendSession,
      },
    });

    expect(result.executed).toHaveLength(1);
    expect(sendSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:worker:subagent:child-1",
        message: expect.stringContaining("Watchdog fail-fast"),
      }),
    );
    expect(saveState).toHaveBeenCalledWith(
      expect.objectContaining({
        runs: {
          "run-1": expect.objectContaining({
            softPromptedAt: NOW,
            lastActionKind: "soft_prompt_child",
          }),
        },
      }),
    );
  });

  it("uses subagent-control abort dependency for hard abort actions", async () => {
    const abortSubagent = vi.fn(async () => {});
    const state = createEmptySubagentLivenessWatchdogState();
    state.runs["run-1"] = { softPromptedAt: NOW - 16 * 60_000 };

    const result = await runSubagentLivenessWatchdogOnce({
      cfg: { agents: { defaults: { subagents: { watchdog: { enabled: true } } } } },
      deps: {
        now: () => NOW,
        loadRuns: () => [makeRun({ createdAt: NOW - 40 * 60_000 })],
        loadState: () => state,
        saveState: vi.fn(),
        abortSubagent,
      },
    });

    expect(result.executed).toMatchObject([{ kind: "hard_abort_child" }]);
    expect(abortSubagent).toHaveBeenCalledWith({
      cfg: { agents: { defaults: { subagents: { watchdog: { enabled: true } } } } },
      sessionKey: "agent:worker:subagent:child-1",
    });
    expect(result.state.runs["run-1"]?.abortCycles).toBe(1);
  });

  it("does not inject controller escalations into parent sessions by default", async () => {
    const sendSession = vi.fn(async () => {});
    const state = createEmptySubagentLivenessWatchdogState();
    state.runs["run-1"] = {
      softPromptedAt: NOW - 16 * 60_000,
      abortCycles: 2,
    };

    const result = await runSubagentLivenessWatchdogOnce({
      cfg: { agents: { defaults: { subagents: { watchdog: { enabled: true } } } } },
      deps: {
        now: () => NOW,
        loadRuns: () => [makeRun({ createdAt: NOW - 60 * 60_000 })],
        loadState: () => state,
        saveState: vi.fn(),
        sendSession,
      },
    });

    expect(result.executed).toMatchObject([{ kind: "escalate_controller" }]);
    expect(sendSession).not.toHaveBeenCalled();
    expect(result.state.runs["run-1"]?.lastActionKind).toBe("escalate_controller");
  });

  it("can opt in to controller escalation delivery", async () => {
    const sendSession = vi.fn(async () => {});
    const state = createEmptySubagentLivenessWatchdogState();
    state.runs["run-1"] = {
      softPromptedAt: NOW - 16 * 60_000,
      abortCycles: 2,
    };

    await runSubagentLivenessWatchdogOnce({
      cfg: {
        agents: {
          defaults: {
            subagents: {
              watchdog: {
                enabled: true,
                controllerNotificationsEnabled: true,
              },
            },
          },
        },
      },
      deps: {
        now: () => NOW,
        loadRuns: () => [makeRun({ createdAt: NOW - 60 * 60_000 })],
        loadState: () => state,
        saveState: vi.fn(),
        sendSession,
      },
    });

    expect(sendSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:telegram:topic:1",
        message: expect.stringContaining("Subagent watchdog escalation"),
      }),
    );
  });

  it("prunes stale watchdog state entries that are no longer active inputs", async () => {
    const state = createEmptySubagentLivenessWatchdogState();
    state.runs["run-1"] = { softPromptedAt: NOW - 1_000 };
    state.runs["session:old-child"] = { softPromptedAt: NOW - 1_000 };

    const result = await runSubagentLivenessWatchdogOnce({
      cfg: { agents: { defaults: { subagents: { watchdog: { enabled: true } } } } },
      deps: {
        now: () => NOW,
        loadRuns: () => [makeRun({ createdAt: NOW - 1_000 })],
        loadState: () => state,
        saveState: vi.fn(),
        sendSession: vi.fn(async () => {}),
      },
    });

    expect(Object.keys(result.state.runs)).toEqual(["run-1"]);
  });

  it("prunes watchdog state for terminal session-store fallback children", async () => {
    const childSessionKey = "agent:worker:subagent:done-child";
    const state = createEmptySubagentLivenessWatchdogState();
    state.runs[`session:${childSessionKey}`] = {
      softPromptedAt: NOW - 1_000,
      lastActionKind: "soft_prompt_child",
    };

    const result = await runSubagentLivenessWatchdogOnce({
      cfg: { agents: { defaults: { subagents: { watchdog: { enabled: true } } } } },
      deps: {
        now: () => NOW,
        loadRuns: () => [],
        loadSupervisorInputs: ({ registryRuns, policy, now }) =>
          buildOpenClawSubagentSupervisorInputs({
            registryRuns,
            sessions: {
              [childSessionKey]: {
                sessionId: "sess-done-child",
                updatedAt: NOW - 1_000,
                endedAt: NOW - 2_000,
                status: "done",
                spawnedBy: "agent:main:telegram:topic:1",
              },
            },
            policy,
            now,
          }),
        loadState: () => state,
        saveState: vi.fn(),
      },
    });

    expect(result.planned).toEqual([]);
    expect(result.state.runs).toEqual({});
  });

  it("merges registry runs with session-level spawned children", async () => {
    const sendSession = vi.fn(async () => {});
    const registryRun = makeRun({ runId: "fresh-registry-run", createdAt: NOW - 1_000 });

    const result = await runSubagentLivenessWatchdogOnce({
      cfg: { agents: { defaults: { subagents: { watchdog: { enabled: true } } } } },
      deps: {
        now: () => NOW,
        loadRuns: () => [registryRun],
        loadSupervisorInputs: ({ registryRuns, policy, now }) =>
          buildOpenClawSubagentSupervisorInputs({
            registryRuns,
            sessions: {
              "agent:main:subagent:diagnostic": {
                sessionId: "sess-child",
                updatedAt: NOW - 20 * 60_000,
                startedAt: NOW - 20 * 60_000,
                status: "running",
                spawnedBy: "agent:main:main",
              },
            },
            policy,
            now,
          }),
        loadState: createEmptySubagentLivenessWatchdogState,
        saveState: vi.fn(),
        sendSession,
      },
    });

    expect(result.planned).toMatchObject([
      {
        kind: "soft_prompt_child",
        runId: "session:agent:main:subagent:diagnostic",
        childSessionKey: "agent:main:subagent:diagnostic",
        providerId: "session-store",
      },
    ]);
    expect(sendSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:subagent:diagnostic",
      }),
    );
  });

  it("supports report-only supervisor runs without sending nudges or aborts", async () => {
    const sendSession = vi.fn(async () => {});
    const abortSubagent = vi.fn(async () => {});
    const saveState = vi.fn();

    const result = await runSubagentLivenessWatchdogOnce({
      cfg: { agents: { defaults: { subagents: { watchdog: { enabled: true } } } } },
      reportOnly: true,
      includeWaitActions: true,
      annotationsByRunId: {
        "run-1": {
          lock: {
            state: "stale",
            lockPath: "/tmp/child.jsonl.lock",
            ageMs: 20 * 60_000,
            staleReasons: ["dead-pid"],
          },
        },
      },
      deps: {
        now: () => NOW,
        loadRuns: () => [makeRun({ createdAt: NOW - 5 * 60_000 })],
        loadState: createEmptySubagentLivenessWatchdogState,
        saveState,
        sendSession,
        abortSubagent,
      },
    });

    expect(result.planned).toMatchObject([{ kind: "nudge_controller" }]);
    expect(result.executed).toEqual([]);
    expect(sendSession).not.toHaveBeenCalled();
    expect(abortSubagent).not.toHaveBeenCalled();
    expect(saveState).toHaveBeenCalledWith(expect.objectContaining({ lastInspectAt: NOW }));
  });
});
