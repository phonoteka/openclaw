import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveStatusJsonOutput } from "./status-json-runtime.ts";

const mocks = vi.hoisted(() => ({
  buildStatusJsonPayload: vi.fn((input) => ({ built: true, input })),
  resolveStatusRuntimeSnapshot: vi.fn(),
}));

vi.mock("./status-json-payload.ts", () => ({
  buildStatusJsonPayload: mocks.buildStatusJsonPayload,
}));

vi.mock("./status-runtime-shared.ts", () => ({
  resolveStatusRuntimeSnapshot: mocks.resolveStatusRuntimeSnapshot,
}));

function createScan() {
  return {
    cfg: { update: { channel: "stable" }, gateway: {} },
    sourceConfig: { gateway: {} },
    summary: { ok: true },
    update: {
      root: "/tmp/openclaw",
      installKind: "package",
      packageManager: "npm",
    },
    osSummary: { platform: "linux" },
    memory: null,
    memoryPlugin: { enabled: true },
    gatewayMode: "local" as const,
    gatewayConnection: { url: "ws://127.0.0.1:18789", urlSource: "config" },
    remoteUrlMissing: false,
    gatewayReachable: true,
    gatewayProbe: { connectLatencyMs: 42, error: null },
    gatewayProbeAuth: { token: "tok" },
    gatewaySelf: { host: "gateway" },
    gatewayProbeAuthWarning: null,
    agentStatus: { agents: [{ id: "main" }], defaultId: "main" },
    secretDiagnostics: [],
    pluginCompatibility: [
      {
        pluginId: "legacy",
        code: "legacy-before-agent-start",
        severity: "warn",
        message: "warn",
      },
    ],
  } satisfies Parameters<typeof resolveStatusJsonOutput>[0]["scan"];
}

describe("status-json-runtime", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.OPENCLAW_STATUS_HOT_PATH_DIAG;
    delete process.env.OPENCLAW_STATUS_FAST_PATH;
    delete process.env.OPENCLAW_LANE_SNAPSHOTS;
    delete process.env.OPENCLAW_SOURCE_ROOT;
    delete process.env.OPENCLAW_BUILD_GIT_COMMIT;
    delete process.env.OPENCLAW_BUILD_GIT_DIRTY;
    delete process.env.OPENCLAW_BUILD_TIMESTAMP;
    delete process.env.OPENCLAW_GATEWAY_STARTED_AT;
    delete process.env.OPENCLAW_VERSION;
    mocks.resolveStatusRuntimeSnapshot.mockResolvedValue({
      securityAudit: { summary: { critical: 1 } },
      usage: { providers: [] },
      health: { ok: true },
      lastHeartbeat: { status: "ok" },
      gatewayService: { label: "LaunchAgent" },
      nodeService: { label: "node" },
    });
  });

  it("builds the full json output for status --json", async () => {
    const result = await resolveStatusJsonOutput({
      scan: createScan(),
      opts: { deep: true, usage: true, timeoutMs: 1234 },
      includeSecurityAudit: true,
      includePluginCompatibility: true,
    });

    expect(mocks.resolveStatusRuntimeSnapshot).toHaveBeenCalledWith({
      config: { update: { channel: "stable" }, gateway: {} },
      sourceConfig: { gateway: {} },
      timeoutMs: 1234,
      usage: true,
      deep: true,
      gatewayReachable: true,
      includeSecurityAudit: true,
      suppressHealthErrors: undefined,
    });
    expect(mocks.buildStatusJsonPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        surface: expect.objectContaining({
          gatewayConnection: { url: "ws://127.0.0.1:18789", urlSource: "config" },
          gatewayProbeAuth: { token: "tok" },
          gatewayService: { label: "LaunchAgent" },
          nodeService: { label: "node" },
        }),
        securityAudit: { summary: { critical: 1 } },
        usage: { providers: [] },
        health: { ok: true },
        lastHeartbeat: { status: "ok" },
        pluginCompatibility: [
          {
            pluginId: "legacy",
            code: "legacy-before-agent-start",
            severity: "warn",
            message: "warn",
          },
        ],
      }),
    );
    expect(result).toEqual({ built: true, input: expect.any(Object) });
  });

  it("includes machine-readable gateway deploy identity in status json diagnostics", async () => {
    process.env.OPENCLAW_SOURCE_ROOT = "/repo/openclaw-source";
    process.env.OPENCLAW_BUILD_GIT_COMMIT = "0123456789abcdef0123456789abcdef01234567";
    process.env.OPENCLAW_BUILD_GIT_DIRTY = "1";
    process.env.OPENCLAW_BUILD_TIMESTAMP = "2026-04-14T10:00:00.000Z";
    process.env.OPENCLAW_GATEWAY_STARTED_AT = "2026-04-14T10:01:00.000Z";
    process.env.OPENCLAW_VERSION = "9.8.7-test";

    await resolveStatusJsonOutput({
      scan: createScan(),
      opts: { deep: true, usage: false, timeoutMs: 500 },
      includeSecurityAudit: false,
      includePluginCompatibility: false,
    });

    expect(mocks.buildStatusJsonPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnostics: expect.objectContaining({
          gatewayDeployIdentity: {
            schemaVersion: "openclaw-runtime-deploy-identity.v1",
            sourceRoot: "/repo/openclaw-source",
            packageVersion: "9.8.7-test",
            gitCommit: "0123456789abcdef0123456789abcdef01234567",
            gitDirty: true,
            sourceState: "dirty",
            buildTimestamp: "2026-04-14T10:00:00.000Z",
            serviceStartedAt: "2026-04-14T10:01:00.000Z",
          },
        }),
      }),
    );
  });

  it("skips optional sections when flags are off", async () => {
    mocks.resolveStatusRuntimeSnapshot.mockResolvedValueOnce({
      securityAudit: undefined,
      usage: undefined,
      health: undefined,
      lastHeartbeat: null,
      gatewayService: { label: "LaunchAgent" },
      nodeService: { label: "node" },
    });

    await resolveStatusJsonOutput({
      scan: createScan(),
      opts: { deep: false, usage: false, timeoutMs: 500 },
      includeSecurityAudit: false,
      includePluginCompatibility: false,
    });

    expect(mocks.resolveStatusRuntimeSnapshot).toHaveBeenCalledWith({
      config: { update: { channel: "stable" }, gateway: {} },
      sourceConfig: { gateway: {} },
      timeoutMs: 500,
      usage: false,
      deep: false,
      gatewayReachable: true,
      includeSecurityAudit: false,
      suppressHealthErrors: undefined,
    });
    expect(mocks.buildStatusJsonPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        surface: expect.objectContaining({
          gatewayProbeAuth: { token: "tok" },
        }),
        securityAudit: undefined,
        usage: undefined,
        health: undefined,
        lastHeartbeat: null,
        pluginCompatibility: undefined,
      }),
    );
  });

  it("adds bounded hot-path diagnostics behind flag without changing status semantics", async () => {
    process.env.OPENCLAW_STATUS_HOT_PATH_DIAG = "1";

    const result = await resolveStatusJsonOutput({
      scan: createScan(),
      opts: { deep: true, usage: true, timeoutMs: 750 },
      includeSecurityAudit: true,
      includePluginCompatibility: true,
    });

    expect(result).toEqual({ built: true, input: expect.any(Object) });
    expect(mocks.buildStatusJsonPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnostics: {
          gatewayDeployIdentity: expect.any(Object),
          statusHotPath: expect.objectContaining({
            enabled: true,
            bounded: true,
            timeoutMs: 750,
            stages: expect.arrayContaining([
              expect.objectContaining({ name: "runtimeSnapshot", durationMs: expect.any(Number) }),
            ]),
            blockers: expect.arrayContaining([
              expect.objectContaining({
                source: "gatewayProbe",
                durationMs: 42,
              }),
            ]),
          }),
        },
      }),
    );
  });

  it("returns degraded fast-path payload when runtime snapshot exceeds threshold behind flag", async () => {
    process.env.OPENCLAW_STATUS_FAST_PATH = "1";
    mocks.resolveStatusRuntimeSnapshot.mockReturnValueOnce(new Promise(() => {}));

    try {
      const resultPromise = resolveStatusJsonOutput({
        scan: createScan(),
        opts: { deep: true, usage: true, timeoutMs: 25 },
        includeSecurityAudit: true,
        includePluginCompatibility: true,
      });

      const raceResult = await Promise.race([
        resultPromise.then(() => "resolved"),
        new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 50)),
      ]);

      expect(raceResult).toBe("resolved");
      await expect(resultPromise).resolves.toEqual({ built: true, input: expect.any(Object) });
      expect(mocks.buildStatusJsonPayload).toHaveBeenCalledWith(
        expect.objectContaining({
          health: expect.objectContaining({
            ok: false,
            degraded: true,
            reason: "status_fast_path_timeout",
          }),
          diagnostics: {
            gatewayDeployIdentity: expect.any(Object),
            statusFastPath: expect.objectContaining({
              enabled: true,
              degraded: true,
              bounded: true,
              reason: "runtime_snapshot_timeout",
              timeoutMs: 25,
            }),
          },
        }),
      );
    } finally {
      delete process.env.OPENCLAW_STATUS_FAST_PATH;
    }
  });

  it("adds bounded schema-compatible lane snapshots behind flag", async () => {
    process.env.OPENCLAW_LANE_SNAPSHOTS = "1";

    await resolveStatusJsonOutput({
      scan: createScan(),
      opts: { deep: true, usage: true, timeoutMs: 500 },
      includeSecurityAudit: true,
    });

    expect(mocks.buildStatusJsonPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnostics: expect.objectContaining({
          laneSnapshots: {
            enabled: true,
            bounded: true,
            snapshots: expect.arrayContaining([
              expect.objectContaining({
                schemaVersion: "1.0.0",
                lane: "control",
                priority: expect.any(Number),
                queueDepth: expect.any(Number),
                activeCount: expect.any(Number),
                oldestQueuedAgeMs: expect.any(Number),
                lastProgressAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
                timeoutCount: expect.any(Number),
              }),
              expect.objectContaining({ lane: "cognition" }),
              expect.objectContaining({ lane: "tools" }),
              expect.objectContaining({ lane: "compaction" }),
              expect.objectContaining({ lane: "memory" }),
              expect.objectContaining({ lane: "maintenance" }),
            ]),
          },
        }),
      }),
    );
    const diagnostics = mocks.buildStatusJsonPayload.mock.calls.at(-1)?.[0].diagnostics;
    expect(diagnostics.laneSnapshots.snapshots).toHaveLength(6);
  });

  it("suppresses health errors when requested", async () => {
    mocks.resolveStatusRuntimeSnapshot.mockResolvedValueOnce({
      securityAudit: undefined,
      usage: undefined,
      health: undefined,
      lastHeartbeat: { status: "ok" },
      gatewayService: { label: "LaunchAgent" },
      nodeService: { label: "node" },
    });

    await resolveStatusJsonOutput({
      scan: createScan(),
      opts: { deep: true, timeoutMs: 500 },
      includeSecurityAudit: false,
      suppressHealthErrors: true,
    });

    expect(mocks.buildStatusJsonPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        surface: expect.objectContaining({
          gatewayProbeAuth: { token: "tok" },
        }),
        health: undefined,
      }),
    );
    expect(mocks.resolveStatusRuntimeSnapshot).toHaveBeenCalledWith({
      config: { update: { channel: "stable" }, gateway: {} },
      sourceConfig: { gateway: {} },
      timeoutMs: 500,
      usage: undefined,
      deep: true,
      gatewayReachable: true,
      includeSecurityAudit: false,
      suppressHealthErrors: true,
    });
  });
});
