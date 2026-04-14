import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import {
  persistSubagentTerminalTombstone,
  recoverParentInboxTerminalPayloadFromTombstoneByRunId,
  readSubagentTerminalTombstoneByRunId,
} from "./subagent-terminal-tombstones.js";

const previousEnv = {
  stateDir: process.env.OPENCLAW_STATE_DIR,
  tombstones: process.env.OPENCLAW_SUBAGENT_TERMINAL_TOMBSTONES,
};

describe("subagent terminal tombstones", () => {
  afterEach(() => {
    if (previousEnv.stateDir == null) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousEnv.stateDir;
    }
    if (previousEnv.tombstones == null) {
      delete process.env.OPENCLAW_SUBAGENT_TERMINAL_TOMBSTONES;
    } else {
      process.env.OPENCLAW_SUBAGENT_TERMINAL_TOMBSTONES = previousEnv.tombstones;
    }
  });

  it("persists a bounded idempotent terminal tombstone after delete cleanup removes the run", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-subagent-tombstone-"));
    process.env.OPENCLAW_STATE_DIR = stateDir;
    process.env.OPENCLAW_SUBAGENT_TERMINAL_TOMBSTONES = "1";

    const entry: SubagentRunRecord = {
      runId: "run-delete-cleanup",
      childSessionKey: "agent:main:subagent:child",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "cleanup with durable tombstone",
      cleanup: "delete",
      createdAt: Date.parse("2026-04-14T10:00:00Z"),
      startedAt: Date.parse("2026-04-14T10:00:01Z"),
      endedAt: Date.parse("2026-04-14T10:00:02Z"),
      outcome: { status: "ok" },
      completionSignalStatus: "delivered",
      completionSignalPath: "runtime-event",
      endedReason: "subagent-complete",
      completionAnnouncedAt: Date.parse("2026-04-14T10:00:03Z"),
    };

    const first = await persistSubagentTerminalTombstone(entry, {
      cleanup: "delete",
      cleanupCompletedAt: Date.parse("2026-04-14T10:00:04Z"),
      lastAppliedEventId: "subagent-terminal:agent:main:main:run-delete-cleanup",
      recoveryStatus: "not-needed",
    });
    const second = await persistSubagentTerminalTombstone(entry, {
      cleanup: "delete",
      cleanupCompletedAt: Date.parse("2026-04-14T10:00:05Z"),
      lastAppliedEventId: "subagent-terminal:agent:main:main:run-delete-cleanup",
      recoveryStatus: "not-needed",
    });

    expect(first.idempotencyKey).toBe(second.idempotencyKey);
    expect(second.duplicate).toBe(true);

    const tombstone = await readSubagentTerminalTombstoneByRunId("run-delete-cleanup");
    expect(tombstone).toMatchObject({
      childRunId: "run-delete-cleanup",
      logicalRunId: "run-delete-cleanup",
      parentSessionKey: "agent:main:main",
      childSessionKey: "agent:main:subagent:child",
      terminalStatus: "completed",
      deliveryStatus: "delivered",
      recoveryStatus: "not-needed",
      cleanup: "delete",
      lastAppliedEventId: "subagent-terminal:agent:main:main:run-delete-cleanup",
    });
    expect(tombstone?.bounded).toBe(true);
  });

  it("recovers parent-visible terminal state from a tombstone without transcript prose", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-subagent-tombstone-"));
    process.env.OPENCLAW_STATE_DIR = stateDir;
    process.env.OPENCLAW_SUBAGENT_TERMINAL_TOMBSTONES = "1";

    const entry: SubagentRunRecord = {
      runId: "run-recover-parent-inbox",
      childSessionKey: "agent:main:subagent:child",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "recover terminal projection",
      cleanup: "delete",
      createdAt: Date.parse("2026-04-14T11:00:00Z"),
      startedAt: Date.parse("2026-04-14T11:00:01Z"),
      endedAt: Date.parse("2026-04-14T11:00:02Z"),
      outcome: { status: "ok" },
      completionSignalStatus: "delivered",
      completionSignalPath: "runtime-event",
      endedReason: "subagent-complete",
    };

    await persistSubagentTerminalTombstone(entry, {
      cleanup: "delete",
      cleanupCompletedAt: Date.parse("2026-04-14T11:00:03Z"),
      lastAppliedEventId: "subagent-terminal:agent:main:main:run-recover-parent-inbox",
      recoveryStatus: "recovered",
    });

    const recovered = await recoverParentInboxTerminalPayloadFromTombstoneByRunId(
      "run-recover-parent-inbox",
    );
    const duplicate = await recoverParentInboxTerminalPayloadFromTombstoneByRunId(
      "run-recover-parent-inbox",
    );

    expect(recovered.status).toBe("recovered");
    expect(duplicate.status).toBe("duplicate");

    const projectionRaw = await fs.readFile(
      path.join(stateDir, "projections", "parent-inbox.json"),
      "utf8",
    );
    const projection = JSON.parse(projectionRaw) as {
      items: Record<string, { outputSummary: string; lifecycleDiagnostics?: unknown }>;
    };
    expect(
      projection.items["subagent-terminal:agent:main:main:run-recover-parent-inbox"],
    ).toMatchObject({
      outputSummary: "",
      lifecycleDiagnostics: expect.objectContaining({
        childSessionKey: "agent:main:subagent:child",
        requesterSessionKey: "agent:main:main",
        source: "subagent-terminal-tombstone",
      }),
    });
  });
});
