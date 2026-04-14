import type { OpenClawConfig } from "../config/types.js";
import { buildRuntimeDeployIdentity } from "../infra/runtime-deploy-identity.js";
import type { UpdateCheckResult } from "../infra/update-check.js";
import { getCommandLaneSnapshots } from "../process/command-queue.js";
import { buildStatusJsonPayload } from "./status-json-payload.ts";
import { buildStatusOverviewSurfaceFromScan } from "./status-overview-surface.ts";
import { resolveStatusRuntimeSnapshot } from "./status-runtime-shared.ts";

type StatusJsonScanLike = {
  cfg: OpenClawConfig;
  sourceConfig: OpenClawConfig;
  summary: Record<string, unknown>;
  update: UpdateCheckResult;
  osSummary: unknown;
  memory: unknown;
  memoryPlugin: unknown;
  gatewayMode: "local" | "remote";
  gatewayConnection: {
    url: string;
    urlSource?: string;
  };
  remoteUrlMissing: boolean;
  gatewayReachable: boolean;
  gatewayProbe:
    | {
        connectLatencyMs?: number | null;
        error?: string | null;
      }
    | null
    | undefined;
  gatewayProbeAuth:
    | {
        token?: string;
        password?: string;
      }
    | null
    | undefined;
  gatewaySelf:
    | {
        host?: string | null;
        ip?: string | null;
        version?: string | null;
        platform?: string | null;
        startedAt?: string | null;
      }
    | null
    | undefined;
  gatewayProbeAuthWarning?: string | null;
  agentStatus: unknown;
  secretDiagnostics: string[];
  pluginCompatibility?: Array<Record<string, unknown>> | null | undefined;
};

type StatusHotPathStage = {
  name: string;
  durationMs: number;
};

type StatusServiceSummary = {
  label: string;
  installed: boolean | null;
  managedByOpenClaw?: boolean;
  loadedText: string;
  runtimeShort?: string | null;
  runtime?: {
    status?: string | null;
    pid?: number | null;
  } | null;
};

function isStatusHotPathDiagEnabled(): boolean {
  const raw = process.env.OPENCLAW_STATUS_HOT_PATH_DIAG?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function isStatusFastPathEnabled(): boolean {
  const raw = process.env.OPENCLAW_STATUS_FAST_PATH?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function isLaneSnapshotsEnabled(): boolean {
  const raw = process.env.OPENCLAW_LANE_SNAPSHOTS?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function nowMs(): number {
  return performance.now();
}

function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round((nowMs() - startedAt) * 100) / 100);
}

function buildStatusHotPathDiagnostics(params: {
  scan: StatusJsonScanLike;
  opts: { timeoutMs?: number };
  stages: StatusHotPathStage[];
}) {
  const blockers: Array<Record<string, unknown>> = params.stages.map((stage) => ({
    source: stage.name,
    durationMs: stage.durationMs,
    kind: "stage",
  }));
  const gatewayProbeLatency = params.scan.gatewayProbe?.connectLatencyMs;
  if (typeof gatewayProbeLatency === "number" && Number.isFinite(gatewayProbeLatency)) {
    blockers.push({
      source: "gatewayProbe",
      durationMs: gatewayProbeLatency,
      kind: "probe",
    });
  }
  blockers.push({
    source: "memory",
    kind: "input",
    state: params.scan.memory == null ? "skipped-or-unavailable" : "present",
  });
  blockers.push({
    source: "agentStatus",
    kind: "input",
    state: params.scan.agentStatus == null ? "missing" : "present",
  });
  return {
    enabled: true,
    bounded: true,
    timeoutMs: params.opts.timeoutMs,
    stages: params.stages,
    blockers,
  };
}

function resolveStatusFastPathTimeoutMs(opts: { timeoutMs?: number }): number {
  const timeoutMs = opts.timeoutMs;
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.max(1, Math.round(timeoutMs));
  }
  return 1_000;
}

function buildFastPathServiceSummary(label: string): StatusServiceSummary {
  return {
    label,
    installed: null,
    loadedText: "degraded fast path: full service aggregation timed out",
    runtimeShort: "unknown",
    runtime: { status: "unknown", pid: null },
  };
}

function buildStatusFastPathDiagnostics(params: {
  timeoutMs: number;
  stages: StatusHotPathStage[];
}) {
  return {
    enabled: true,
    degraded: true,
    bounded: true,
    reason: "runtime_snapshot_timeout",
    timeoutMs: params.timeoutMs,
    source: "runtimeSnapshot",
    stages: params.stages,
    blocker: {
      source: "runtimeSnapshot",
      kind: "timeout",
      thresholdMs: params.timeoutMs,
    },
  };
}

function buildStatusFastPathHealth(params: { timeoutMs: number }) {
  return {
    ok: false,
    degraded: true,
    reason: "status_fast_path_timeout",
    message: "Status used a degraded fast-path payload because full aggregation timed out.",
    timeoutMs: params.timeoutMs,
  };
}

function buildLaneSnapshotDiagnostics() {
  return {
    enabled: true,
    bounded: true,
    snapshots: getCommandLaneSnapshots(),
  };
}

function buildGatewayDeployIdentityDiagnostics(scan: StatusJsonScanLike) {
  return buildRuntimeDeployIdentity({
    sourceRoot: typeof scan.update.root === "string" ? scan.update.root : undefined,
    serviceStartedAt: scan.gatewaySelf?.startedAt ?? undefined,
  });
}

function timeoutAfterMs(ms: number): Promise<"timeout"> {
  return new Promise((resolve) => {
    setTimeout(() => resolve("timeout"), ms).unref?.();
  });
}

export async function resolveStatusJsonOutput(params: {
  scan: StatusJsonScanLike;
  opts: {
    deep?: boolean;
    usage?: boolean;
    timeoutMs?: number;
  };
  includeSecurityAudit: boolean;
  includePluginCompatibility?: boolean;
  suppressHealthErrors?: boolean;
}) {
  const { scan, opts } = params;
  const hotPathDiagEnabled = isStatusHotPathDiagEnabled();
  const fastPathEnabled = isStatusFastPathEnabled();
  const laneSnapshotsEnabled = isLaneSnapshotsEnabled();
  const stages: StatusHotPathStage[] = [];
  const runtimeSnapshotStartedAt = nowMs();
  const runtimeSnapshotPromise = resolveStatusRuntimeSnapshot({
    config: scan.cfg,
    sourceConfig: scan.sourceConfig,
    timeoutMs: opts.timeoutMs,
    usage: opts.usage,
    deep: opts.deep,
    gatewayReachable: scan.gatewayReachable,
    includeSecurityAudit: params.includeSecurityAudit,
    suppressHealthErrors: params.suppressHealthErrors,
  });
  const fastPathTimeoutMs = resolveStatusFastPathTimeoutMs(opts);
  const runtimeSnapshotResult = fastPathEnabled
    ? await Promise.race([runtimeSnapshotPromise, timeoutAfterMs(fastPathTimeoutMs)])
    : await runtimeSnapshotPromise;
  if (runtimeSnapshotResult === "timeout") {
    stages.push({
      name: "runtimeSnapshot",
      durationMs: elapsedMs(runtimeSnapshotStartedAt),
    });
    return buildStatusJsonPayload({
      summary: scan.summary,
      surface: buildStatusOverviewSurfaceFromScan({
        scan: scan as never,
        gatewayService: buildFastPathServiceSummary("gateway"),
        nodeService: buildFastPathServiceSummary("node"),
      }),
      osSummary: scan.osSummary,
      memory: scan.memory,
      memoryPlugin: scan.memoryPlugin,
      agents: scan.agentStatus,
      secretDiagnostics: scan.secretDiagnostics,
      securityAudit: undefined,
      health: buildStatusFastPathHealth({ timeoutMs: fastPathTimeoutMs }),
      usage: undefined,
      lastHeartbeat: null,
      pluginCompatibility: params.includePluginCompatibility ? scan.pluginCompatibility : undefined,
      diagnostics: {
        gatewayDeployIdentity: buildGatewayDeployIdentityDiagnostics(scan),
        statusFastPath: buildStatusFastPathDiagnostics({
          timeoutMs: fastPathTimeoutMs,
          stages,
        }),
        ...(laneSnapshotsEnabled ? { laneSnapshots: buildLaneSnapshotDiagnostics() } : {}),
      },
    });
  }
  const { securityAudit, usage, health, lastHeartbeat, gatewayService, nodeService } =
    runtimeSnapshotResult;
  if (hotPathDiagEnabled) {
    stages.push({
      name: "runtimeSnapshot",
      durationMs: elapsedMs(runtimeSnapshotStartedAt),
    });
  }

  const payloadBuildStartedAt = nowMs();
  const diagnostics = {
    gatewayDeployIdentity: buildGatewayDeployIdentityDiagnostics(scan),
    ...(hotPathDiagEnabled
      ? {
          statusHotPath: buildStatusHotPathDiagnostics({
            scan,
            opts,
            stages,
          }),
        }
      : {}),
    ...(laneSnapshotsEnabled ? { laneSnapshots: buildLaneSnapshotDiagnostics() } : {}),
  };
  if (hotPathDiagEnabled) {
    stages.push({
      name: "payloadBuild",
      durationMs: elapsedMs(payloadBuildStartedAt),
    });
  }
  return buildStatusJsonPayload({
    summary: scan.summary,
    surface: buildStatusOverviewSurfaceFromScan({
      scan: scan as never,
      gatewayService,
      nodeService,
    }),
    osSummary: scan.osSummary,
    memory: scan.memory,
    memoryPlugin: scan.memoryPlugin,
    agents: scan.agentStatus,
    secretDiagnostics: scan.secretDiagnostics,
    securityAudit,
    health,
    usage,
    lastHeartbeat,
    pluginCompatibility: params.includePluginCompatibility ? scan.pluginCompatibility : undefined,
    diagnostics,
  });
}
