import { describe, expect, it } from "vitest";
import {
  createSqliteVecUnavailableReporter,
  MEMORY_DEGRADED_HEALTH_ENV,
  SQLITE_VEC_DIAG_RATE_LIMIT_ENV,
} from "./sqlite-vec-diagnostics.js";

describe("sqlite-vec unavailable diagnostics", () => {
  it("rate-limits repeated same-cause reports behind flag while preserving exact cause fields", () => {
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const diagnostics: Array<Record<string, unknown>> = [];
    let now = 1_000;
    const reporter = createSqliteVecUnavailableReporter({
      env: { [SQLITE_VEC_DIAG_RATE_LIMIT_ENV]: "1" },
      windowMs: 60_000,
      now: () => now,
      warn: (message, meta) => logs.push({ message, meta }),
      emitDiagnostic: (payload) => diagnostics.push(payload),
    });

    const failure = {
      error: "Cannot find package 'sqlite-vec'",
      packageName: "sqlite-vec",
      extensionPath: "/opt/openclaw/sqlite-vec.dylib",
      loadMethod: "import" as const,
      fallback: "fts" as const,
    };

    reporter.report(failure);
    reporter.report(failure);
    reporter.report(failure);

    expect(logs).toHaveLength(1);
    expect(diagnostics).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      message: "sqlite-vec unavailable: Cannot find package 'sqlite-vec'",
      meta: {
        packageName: "sqlite-vec",
        extensionPath: "/opt/openclaw/sqlite-vec.dylib",
        loadMethod: "import",
        fallback: "fts",
        error: "Cannot find package 'sqlite-vec'",
      },
    });
    expect(diagnostics[0]).toMatchObject({
      type: "memory.sqlite_vec.unavailable",
      packageName: "sqlite-vec",
      extensionPath: "/opt/openclaw/sqlite-vec.dylib",
      loadMethod: "import",
      fallback: "fts",
      error: "Cannot find package 'sqlite-vec'",
      suppressedSinceLastReport: 0,
    });

    now += 60_001;
    reporter.report(failure);

    expect(logs).toHaveLength(2);
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[1]).toMatchObject({
      suppressedSinceLastReport: 2,
    });

    reporter.report({
      ...failure,
      error: "dlopen failed: wrong architecture",
      loadMethod: "extension-path",
    });

    expect(logs).toHaveLength(3);
    expect(diagnostics).toHaveLength(3);
    expect(diagnostics[2]).toMatchObject({
      error: "dlopen failed: wrong architecture",
      loadMethod: "extension-path",
    });
  });

  it("collapses repeated sqlite-vec unavailable reports into one degraded health condition", () => {
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const diagnostics: Array<Record<string, unknown>> = [];
    const reporter = createSqliteVecUnavailableReporter({
      env: { [MEMORY_DEGRADED_HEALTH_ENV]: "1" },
      windowMs: 60_000,
      now: () => 10_000,
      warn: (message, meta) => logs.push({ message, meta }),
      emitDiagnostic: (payload) => diagnostics.push(payload),
    });

    const failure = {
      error: "Cannot find package 'sqlite-vec'",
      packageName: "sqlite-vec",
      extensionPath: "/opt/openclaw/sqlite-vec.dylib",
      loadMethod: "import" as const,
      fallback: "fts" as const,
    };

    reporter.report(failure);
    reporter.report(failure);
    reporter.report(failure);

    expect(logs).toHaveLength(1);
    expect(diagnostics).toHaveLength(1);
    expect(logs[0]?.meta).toMatchObject({
      diagnosticType: "memory.sqlite_vec.unavailable",
      healthState: "degraded",
      packageName: "sqlite-vec",
      extensionPath: "/opt/openclaw/sqlite-vec.dylib",
      loadMethod: "import",
      fallback: "fts",
      error: "Cannot find package 'sqlite-vec'",
    });
  });
});
