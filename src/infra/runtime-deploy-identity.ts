import { spawnSync } from "node:child_process";
import { VERSION } from "../version.js";

export type RuntimeDeployIdentity = {
  schemaVersion: "openclaw-runtime-deploy-identity.v1";
  sourceRoot: string;
  packageVersion: string;
  gitCommit: string | null;
  gitDirty: boolean | null;
  sourceState: "clean" | "dirty" | "unknown";
  buildTimestamp: string | null;
  serviceStartedAt: string;
};

const PROCESS_STARTED_AT = new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString();

function readNonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function readEnvBoolean(value: string | undefined): boolean | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (["1", "true", "yes", "dirty"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "clean"].includes(normalized)) {
    return false;
  }
  return undefined;
}

function readGitOutput(sourceRoot: string, args: string[]): string | undefined {
  try {
    const result = spawnSync("git", args, {
      cwd: sourceRoot,
      encoding: "utf8",
      timeout: 750,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.status !== 0) {
      return undefined;
    }
    return readNonEmpty(result.stdout);
  } catch {
    return undefined;
  }
}

function resolveGitCommit(params: { sourceRoot: string; env: NodeJS.ProcessEnv }): string | null {
  return (
    readNonEmpty(params.env.OPENCLAW_BUILD_GIT_COMMIT) ??
    readGitOutput(params.sourceRoot, ["rev-parse", "HEAD"]) ??
    null
  );
}

function resolveGitDirty(params: { sourceRoot: string; env: NodeJS.ProcessEnv }): boolean | null {
  const explicit = readEnvBoolean(params.env.OPENCLAW_BUILD_GIT_DIRTY);
  if (explicit !== undefined) {
    return explicit;
  }
  const status = readGitOutput(params.sourceRoot, ["status", "--porcelain"]);
  return status === undefined ? null : status.length > 0;
}

export function buildRuntimeDeployIdentity(
  params: {
    sourceRoot?: string | null;
    serviceStartedAt?: string | null;
    env?: NodeJS.ProcessEnv;
  } = {},
): RuntimeDeployIdentity {
  const env = params.env ?? process.env;
  const sourceRoot = readNonEmpty(env.OPENCLAW_SOURCE_ROOT) ?? params.sourceRoot ?? process.cwd();
  const packageVersion =
    readNonEmpty(env.OPENCLAW_VERSION) ??
    readNonEmpty(env.OPENCLAW_SERVICE_VERSION) ??
    readNonEmpty(env.npm_package_version) ??
    VERSION;
  const gitDirty = resolveGitDirty({ sourceRoot, env });
  return {
    schemaVersion: "openclaw-runtime-deploy-identity.v1",
    sourceRoot,
    packageVersion,
    gitCommit: resolveGitCommit({ sourceRoot, env }),
    gitDirty,
    sourceState: gitDirty === true ? "dirty" : gitDirty === false ? "clean" : "unknown",
    buildTimestamp: readNonEmpty(env.OPENCLAW_BUILD_TIMESTAMP) ?? null,
    serviceStartedAt:
      readNonEmpty(env.OPENCLAW_GATEWAY_STARTED_AT) ??
      readNonEmpty(params.serviceStartedAt ?? undefined) ??
      PROCESS_STARTED_AT,
  };
}
