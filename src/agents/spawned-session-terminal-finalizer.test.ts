import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  onDiagnosticEvent,
  resetDiagnosticEventsForTest,
  type DiagnosticEvent,
} from "../infra/diagnostic-events.js";
import { maybeFinalizeSpawnedSessionTerminal } from "./spawned-session-terminal-finalizer.js";

describe("spawned session terminal finalizer", () => {
  afterEach(() => {
    resetDiagnosticEventsForTest();
    vi.restoreAllMocks();
  });

  it("emits one terminal event and one parent inbox item for spawnedBy sessions without registry runs", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-spawned-terminal-"));
    const env = {
      ...process.env,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_SPAWNED_SESSION_TERMINAL_FINALIZER: "1",
    };
    const events: DiagnosticEvent[] = [];
    const stop = onDiagnosticEvent((event) => {
      if (event.type === "subagent.terminal") {
        events.push(event);
      }
    });

    try {
      const result = await maybeFinalizeSpawnedSessionTerminal({
        env,
        sessionKey: "agent:main:subagent:child",
        runId: "run-child-1",
        entry: {
          spawnedBy: "agent:main:parent",
          label: "child worker",
          updatedAt: 1,
        },
        event: {
          ts: 2_000,
          data: {
            phase: "end",
            startedAt: 1_000,
            endedAt: 2_000,
          },
        },
      });
      const duplicate = await maybeFinalizeSpawnedSessionTerminal({
        env,
        sessionKey: "agent:main:subagent:child",
        runId: "run-child-1",
        entry: {
          spawnedBy: "agent:main:parent",
          label: "child worker",
          updatedAt: 1,
        },
        event: {
          ts: 2_001,
          data: {
            phase: "end",
            startedAt: 1_000,
            endedAt: 2_000,
          },
        },
      });

      expect(result.status).toBe("emitted");
      expect(duplicate.status).toBe("duplicate");
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual(
        expect.objectContaining({
          type: "subagent.terminal",
          parentRunId: "agent:main:parent",
          subagentRunId: "run-child-1",
          requesterSessionKey: "agent:main:parent",
          childSessionKey: "agent:main:subagent:child",
          terminalStatus: "completed",
          endedReason: "subagent-complete",
          idempotencyKey:
            "subagent-terminal:agent:main:parent:agent:main:subagent:child:run-child-1",
        }),
      );

      const projectionRaw = await fs.readFile(
        path.join(stateDir, "projections", "parent-inbox.json"),
        "utf8",
      );
      const projection = JSON.parse(projectionRaw) as {
        items: Record<string, { terminalStatus: string; lifecycleDiagnostics?: unknown }>;
      };
      expect(Object.keys(projection.items)).toEqual([
        "subagent-terminal:agent:main:parent:agent:main:subagent:child:run-child-1",
      ]);
      expect(
        projection.items[
          "subagent-terminal:agent:main:parent:agent:main:subagent:child:run-child-1"
        ],
      ).toEqual(
        expect.objectContaining({
          terminalStatus: "completed",
          lifecycleDiagnostics: expect.objectContaining({
            childSessionKey: "agent:main:subagent:child",
            requesterSessionKey: "agent:main:parent",
            source: "spawned-session-finalizer",
          }),
        }),
      );
    } finally {
      stop();
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("skips when disabled, non-spawned, or non-terminal", async () => {
    await expect(
      maybeFinalizeSpawnedSessionTerminal({
        env: {},
        sessionKey: "agent:main:subagent:child",
        runId: "run-disabled",
        entry: { spawnedBy: "agent:main:parent", updatedAt: 1 },
        event: { ts: 1, data: { phase: "end" } },
      }),
    ).resolves.toEqual({ status: "disabled" });

    await expect(
      maybeFinalizeSpawnedSessionTerminal({
        env: { OPENCLAW_SPAWNED_SESSION_TERMINAL_FINALIZER: "1" },
        sessionKey: "agent:main:main",
        runId: "run-main",
        entry: { updatedAt: 1 },
        event: { ts: 1, data: { phase: "end" } },
      }),
    ).resolves.toEqual({ status: "not_spawned" });

    await expect(
      maybeFinalizeSpawnedSessionTerminal({
        env: { OPENCLAW_SPAWNED_SESSION_TERMINAL_FINALIZER: "1" },
        sessionKey: "agent:main:subagent:child",
        runId: "run-start",
        entry: { spawnedBy: "agent:main:parent", updatedAt: 1 },
        event: { ts: 1, data: { phase: "start" } },
      }),
    ).resolves.toEqual({ status: "not_terminal" });
  });
});
