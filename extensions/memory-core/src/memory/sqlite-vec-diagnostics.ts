export const SQLITE_VEC_DIAG_RATE_LIMIT_ENV = "OPENCLAW_MEMORY_VEC_DIAG_RATE_LIMIT";
export const MEMORY_DEGRADED_HEALTH_ENV = "OPENCLAW_MEMORY_DEGRADED_HEALTH";

export type SqliteVecLoadMethod = "import" | "extension-path" | "package" | "timeout";
export type SqliteVecFallback = "fts" | "keyword" | "none";

export type SqliteVecUnavailableReport = {
  error: string;
  packageName: "sqlite-vec";
  extensionPath?: string;
  loadMethod: SqliteVecLoadMethod;
  fallback: SqliteVecFallback;
};

export type SqliteVecUnavailableDiagnostic = SqliteVecUnavailableReport & {
  type: "memory.sqlite_vec.unavailable";
  healthState: "degraded";
  suppressedSinceLastReport: number;
};

type ReporterState = {
  lastReportedAt: number;
  suppressedSinceLastReport: number;
};

export function isSqliteVecDiagRateLimitEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[SQLITE_VEC_DIAG_RATE_LIMIT_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || isMemoryDegradedHealthEnabled(env);
}

export function isMemoryDegradedHealthEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[MEMORY_DEGRADED_HEALTH_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function buildCauseKey(report: SqliteVecUnavailableReport): string {
  return JSON.stringify({
    packageName: report.packageName,
    extensionPath: report.extensionPath ?? null,
    loadMethod: report.loadMethod,
    fallback: report.fallback,
    error: report.error,
  });
}

function buildMessage(report: SqliteVecUnavailableReport): string {
  return `sqlite-vec unavailable: ${report.error}`;
}

function buildMetadata(report: SqliteVecUnavailableReport): Record<string, unknown> {
  return {
    diagnosticType: "memory.sqlite_vec.unavailable",
    healthState: "degraded",
    packageName: report.packageName,
    extensionPath: report.extensionPath,
    loadMethod: report.loadMethod,
    fallback: report.fallback,
    error: report.error,
  };
}

export function createSqliteVecUnavailableReporter(params: {
  env?: Record<string, string | undefined>;
  windowMs?: number;
  now?: () => number;
  warn(message: string, meta?: Record<string, unknown>): void;
  emitDiagnostic?(payload: SqliteVecUnavailableDiagnostic): void;
}) {
  const state = new Map<string, ReporterState>();
  const windowMs = params.windowMs ?? 60_000;
  const now = params.now ?? Date.now;

  return {
    report(report: SqliteVecUnavailableReport): {
      logged: boolean;
      suppressedSinceLastReport: number;
    } {
      if (!isSqliteVecDiagRateLimitEnabled(params.env)) {
        params.warn(buildMessage(report));
        return { logged: true, suppressedSinceLastReport: 0 };
      }

      const key = buildCauseKey(report);
      const currentTime = now();
      const current = state.get(key);
      if (current && currentTime - current.lastReportedAt < windowMs) {
        current.suppressedSinceLastReport += 1;
        return {
          logged: false,
          suppressedSinceLastReport: current.suppressedSinceLastReport,
        };
      }

      const suppressedSinceLastReport = current?.suppressedSinceLastReport ?? 0;
      state.set(key, {
        lastReportedAt: currentTime,
        suppressedSinceLastReport: 0,
      });

      const diagnostic: SqliteVecUnavailableDiagnostic = {
        type: "memory.sqlite_vec.unavailable",
        healthState: "degraded",
        ...report,
        suppressedSinceLastReport,
      };
      params.warn(buildMessage(report), buildMetadata(report));
      params.emitDiagnostic?.(diagnostic);
      return { logged: true, suppressedSinceLastReport };
    },
    reset() {
      state.clear();
    },
  };
}
