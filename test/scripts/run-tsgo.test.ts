import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();
const REPO_ROOT = path.resolve(".");
const RUN_TSGO = path.join(REPO_ROOT, "scripts", "run-tsgo.mjs");

function writeFakeTsgo(dir: string, source: string): string {
  const filePath = path.join(dir, "fake-tsgo.mjs");
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${source}\n`, "utf8");
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

describe("run-tsgo wrapper", () => {
  it("prints runtime policy and forwards successful tsgo output", () => {
    const dir = createTempDir("openclaw-run-tsgo-success-");
    const fakeTsgo = writeFakeTsgo(
      dir,
      "console.log(JSON.stringify(process.argv.slice(2))); process.exit(0);",
    );

    const result = spawnSync(process.execPath, [RUN_TSGO], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        OPENCLAW_TSGO_BIN: fakeTsgo,
        OPENCLAW_LOCAL_CHECK: "0",
        OPENCLAW_TSGO_TIMEOUT_MS: "0",
        OPENCLAW_TSGO_PROGRESS_MS: "0",
      },
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain("[tsgo] starting mode=full timeout=off progress=off");
    expect(result.stderr).toContain(`[tsgo] bin=${fakeTsgo}`);
    expect(result.stderr).toContain("[tsgo] args=--declaration false");
    expect(result.stdout).toContain('["--declaration","false"]');
  });

  it("times out silent tsgo children with heartbeat diagnostics", () => {
    const dir = createTempDir("openclaw-run-tsgo-timeout-");
    const fakeTsgo = writeFakeTsgo(dir, "setTimeout(() => undefined, 10_000);");

    const result = spawnSync(process.execPath, [RUN_TSGO], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        OPENCLAW_TSGO_BIN: fakeTsgo,
        OPENCLAW_LOCAL_CHECK: "0",
        OPENCLAW_TSGO_TIMEOUT_MS: "120",
        OPENCLAW_TSGO_PROGRESS_MS: "30",
        OPENCLAW_TSGO_KILL_GRACE_MS: "30",
      },
    });

    expect(result.status).toBe(124);
    expect(result.stderr).toContain("[tsgo] starting mode=full timeout=120ms progress=30ms");
    expect(result.stderr).toContain("[tsgo] still running elapsed=");
    expect(result.stderr).toContain("[tsgo] timed out after 120ms");
  });
});
