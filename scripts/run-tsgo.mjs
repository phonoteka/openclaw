import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  acquireLocalHeavyCheckLockSync,
  applyLocalTsgoPolicy,
  resolveTsgoRuntimePolicy,
  shouldAcquireLocalHeavyCheckLockForTsgo,
} from "./lib/local-heavy-check-runtime.mjs";

const { args: finalArgs, env } = applyLocalTsgoPolicy(process.argv.slice(2), process.env);
const runtimePolicy = resolveTsgoRuntimePolicy(finalArgs, env);

const tsgoPath = process.env.OPENCLAW_TSGO_BIN
  ? path.resolve(process.env.OPENCLAW_TSGO_BIN)
  : path.resolve("node_modules", ".bin", "tsgo");
const tsBuildInfoFile = readFlagValue(finalArgs, "--tsBuildInfoFile");
if (tsBuildInfoFile) {
  fs.mkdirSync(path.dirname(path.resolve(tsBuildInfoFile)), { recursive: true });
}

const releaseLock = shouldAcquireLocalHeavyCheckLockForTsgo(finalArgs, env)
  ? acquireLocalHeavyCheckLockSync({
      cwd: process.cwd(),
      env,
      toolName: "tsgo",
      ownerDetails: {
        args: finalArgs,
        mode: runtimePolicy.mode,
        timeoutMs: runtimePolicy.timeoutMs,
      },
    })
  : () => {};

try {
  const exitCode = await runTsgo({
    tsgoPath,
    args: finalArgs,
    env,
    runtimePolicy,
    releaseLock,
  });
  process.exitCode = exitCode;
} finally {
  releaseLock();
}

async function runTsgo(params) {
  const startedAt = Date.now();
  const argsText = params.args.length > 0 ? params.args.join(" ") : "(none)";
  const goEnvText = [
    params.env.GOGC ? `GOGC=${params.env.GOGC}` : "",
    params.env.GOMEMLIMIT ? `GOMEMLIMIT=${params.env.GOMEMLIMIT}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  if (params.runtimePolicy.heavyRun) {
    console.error(
      `[tsgo] starting mode=${params.runtimePolicy.mode} timeout=${formatDuration(
        params.runtimePolicy.timeoutMs,
      )} progress=${formatDuration(params.runtimePolicy.progressMs)}`,
    );
    console.error(`[tsgo] bin=${params.tsgoPath}`);
    console.error(`[tsgo] args=${argsText}`);
    if (goEnvText) {
      console.error(`[tsgo] env=${goEnvText}`);
    }
  }

  const child = spawn(params.tsgoPath, params.args, {
    stdio: "inherit",
    env: params.env,
    shell: process.platform === "win32",
  });

  params.releaseLock.updateOwner?.({
    childPid: child.pid,
    args: params.args,
    mode: params.runtimePolicy.mode,
    timeoutMs: params.runtimePolicy.timeoutMs,
    progressMs: params.runtimePolicy.progressMs,
  });

  let timedOut = false;
  let closed = false;
  let killTimer;
  const timeoutTimer =
    params.runtimePolicy.timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          console.error(
            `[tsgo] timed out after ${formatDuration(params.runtimePolicy.timeoutMs)}; sending SIGTERM to childPid=${child.pid ?? "unknown"}`,
          );
          child.kill("SIGTERM");
          killTimer = setTimeout(() => {
            if (!closed) {
              console.error(
                `[tsgo] child did not exit within ${formatDuration(
                  params.runtimePolicy.killGraceMs,
                )}; sending SIGKILL to childPid=${child.pid ?? "unknown"}`,
              );
              child.kill("SIGKILL");
            }
          }, params.runtimePolicy.killGraceMs);
          killTimer.unref?.();
        }, params.runtimePolicy.timeoutMs)
      : undefined;
  timeoutTimer?.unref?.();

  const progressTimer =
    params.runtimePolicy.progressMs > 0
      ? setInterval(() => {
          const elapsedMs = Date.now() - startedAt;
          const stats = readProcessStats(child.pid);
          console.error(
            `[tsgo] still running elapsed=${formatDuration(elapsedMs)} childPid=${
              child.pid ?? "unknown"
            } mode=${params.runtimePolicy.mode}${stats ? ` ${stats}` : ""}`,
          );
        }, params.runtimePolicy.progressMs)
      : undefined;
  progressTimer?.unref?.();

  try {
    return await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        closed = true;
        if (timedOut) {
          resolve(124);
          return;
        }
        if (typeof code === "number") {
          resolve(code);
          return;
        }
        console.error(`[tsgo] exited from signal=${signal ?? "unknown"}`);
        resolve(1);
      });
    });
  } finally {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
    }
    if (killTimer) {
      clearTimeout(killTimer);
    }
    if (progressTimer) {
      clearInterval(progressTimer);
    }
  }
}

function readFlagValue(args, name) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === name) {
      return args[index + 1];
    }
    if (arg.startsWith(`${name}=`)) {
      return arg.slice(name.length + 1);
    }
  }
  return undefined;
}

function readProcessStats(pid) {
  if (typeof pid !== "number" || !Number.isFinite(pid)) {
    return "";
  }
  if (process.platform === "win32") {
    return "";
  }
  const result = spawnSync("ps", ["-o", "rss=,pcpu=", "-p", String(pid)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0) {
    return "";
  }
  const [rssKb, cpuPercent] = result.stdout.trim().split(/\s+/);
  const rss = Number.parseInt(rssKb, 10);
  if (!Number.isFinite(rss)) {
    return "";
  }
  const rssMiB = Math.round(rss / 1024);
  return `rss=${rssMiB}MiB cpu=${cpuPercent ?? "?"}%`;
}

function formatDuration(ms) {
  if (!ms) {
    return "off";
  }
  if (ms < 1000) {
    return `${ms}ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(seconds >= 10 ? 0 : 1)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainderSeconds = Math.round(seconds % 60);
  return `${minutes}m ${remainderSeconds}s`;
}
