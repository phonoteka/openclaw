import fs from "node:fs/promises";
import path from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { SessionManager } from "@mariozechner/pi-coding-agent";

export const PROMPT_ARTIFACT_SUMMARY_SHADOW_ENV = "OPENCLAW_PROMPT_ARTIFACT_SUMMARY_SHADOW";
export const PROMPT_USE_ARTIFACT_SUMMARY_ENV = "OPENCLAW_PROMPT_USE_ARTIFACT_SUMMARY";
export const PROMPT_ARTIFACT_SUMMARY_STRICT_ENV = "OPENCLAW_PROMPT_ARTIFACT_SUMMARY_STRICT";

const MAX_ARTIFACT_REFS = 8;
const MAX_PREVIEW_CHARS = 2_000;
const DEFAULT_SUMMARY_REPLACEMENT_THRESHOLD_CHARS = 4_096;

export type PromptArtifactRef = {
  artifactId: string;
  uri: string;
  kind: "tool-output";
  contentType: "text/plain";
  sizeBytes: number;
  sha256: string;
  producerEventId: string;
  createdAt: string;
  retentionClass: "session";
  preview: string;
  sensitivity?: "internal";
};

export type PromptArtifactSummary = {
  artifactRef: PromptArtifactRef;
  toolCallId?: string;
  toolName?: string;
  sizeChars: number;
  isSynthetic: boolean;
};

export type PromptArtifactSummaryShadowContext = {
  mode: "observe" | "enforce";
  source: "tool-output-artifact-shadow";
  bounded: true;
  maxRefs: number;
  messageCount: number;
  artifactRefs: PromptArtifactRef[];
  summaries: PromptArtifactSummary[];
};

type ToolOutputArtifactManifestEntry = {
  kind?: unknown;
  digest?: unknown;
  sizeBytes?: unknown;
  sizeChars?: unknown;
  preview?: unknown;
  path?: unknown;
  producer?: {
    toolCallId?: unknown;
    toolName?: unknown;
    isSynthetic?: unknown;
  };
};

export function isPromptArtifactSummaryShadowEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env[PROMPT_ARTIFACT_SUMMARY_SHADOW_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function isPromptUseArtifactSummaryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env[PROMPT_USE_ARTIFACT_SUMMARY_ENV] ?? env[PROMPT_ARTIFACT_SUMMARY_STRICT_ENV])
    ?.trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function resolvePromptArtifactSummaryMode(
  env: NodeJS.ProcessEnv = process.env,
): "observe" | "enforce" | undefined {
  if (isPromptUseArtifactSummaryEnabled(env)) {
    return "enforce";
  }
  if (isPromptArtifactSummaryShadowEnabled(env)) {
    return "observe";
  }
  return undefined;
}

function sanitizePathToken(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return sanitized || "unknown";
}

function resolveArtifactRoot(sessionManager: SessionManager): string {
  const sessionDir = (
    sessionManager as { getSessionDir?: () => string | undefined }
  ).getSessionDir?.();
  if (sessionDir && sessionDir.trim()) {
    return path.join(sessionDir, "tool-output-artifacts");
  }
  const sessionFile = (
    sessionManager as { getSessionFile?: () => string | undefined }
  ).getSessionFile?.();
  if (sessionFile && sessionFile.trim()) {
    return path.join(path.dirname(sessionFile), "tool-output-artifacts");
  }
  const sessionId =
    (sessionManager as { getSessionId?: () => string | undefined }).getSessionId?.() ?? "memory";
  return path.join("/tmp", "openclaw-tool-output-artifacts", sanitizePathToken(sessionId));
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function readNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function normalizeSha256(digest: string): string | undefined {
  const raw = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
  return /^[a-f0-9]{64}$/.test(raw) ? raw : undefined;
}

async function normalizeManifestEntry(
  entry: ToolOutputArtifactManifestEntry,
): Promise<PromptArtifactSummary | undefined> {
  if (entry.kind !== "text") {
    return undefined;
  }
  const digest = readString(entry.digest);
  const sha256 = digest ? normalizeSha256(digest) : undefined;
  const artifactPath = readString(entry.path);
  const sizeBytes = readNonNegativeInteger(entry.sizeBytes);
  const sizeChars = readNonNegativeInteger(entry.sizeChars);
  if (!digest || !sha256 || !artifactPath || sizeBytes === undefined || sizeChars === undefined) {
    return undefined;
  }
  const preview = (readString(entry.preview) ?? "").slice(0, MAX_PREVIEW_CHARS);
  const toolCallId = readString(entry.producer?.toolCallId);
  const toolName = readString(entry.producer?.toolName);
  const producerEventId = toolCallId ?? digest;
  let createdAt = new Date(0).toISOString();
  try {
    const stat = await fs.stat(artifactPath);
    createdAt = stat.mtime.toISOString();
  } catch {
    // The ref is still useful in observe mode even if the artifact disappeared after manifest write.
  }
  const artifactRef: PromptArtifactRef = {
    artifactId: digest,
    uri: `file://${artifactPath}`,
    kind: "tool-output",
    contentType: "text/plain",
    sizeBytes,
    sha256,
    producerEventId,
    createdAt,
    retentionClass: "session",
    preview,
    sensitivity: "internal",
  };
  return {
    artifactRef,
    toolCallId,
    toolName,
    sizeChars,
    isSynthetic: entry.producer?.isSynthetic === true,
  };
}

export async function readPromptArtifactSummaryShadowContext(params: {
  sessionManager: SessionManager;
  messages: AgentMessage[];
  env?: NodeJS.ProcessEnv;
  maxRefs?: number;
}): Promise<PromptArtifactSummaryShadowContext | undefined> {
  const mode = resolvePromptArtifactSummaryMode(params.env);
  if (!mode) {
    return undefined;
  }
  const maxRefs = Math.max(1, Math.min(params.maxRefs ?? MAX_ARTIFACT_REFS, MAX_ARTIFACT_REFS));
  const manifestPath = path.join(resolveArtifactRoot(params.sessionManager), "manifest.jsonl");
  let raw = "";
  try {
    raw = await fs.readFile(manifestPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw err;
  }

  const summaries: PromptArtifactSummary[] = [];
  const seen = new Set<string>();
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  for (const line of lines.slice(-maxRefs * 2).toReversed()) {
    let parsed: ToolOutputArtifactManifestEntry;
    try {
      parsed = JSON.parse(line) as ToolOutputArtifactManifestEntry;
    } catch {
      continue;
    }
    const summary = await normalizeManifestEntry(parsed);
    if (!summary || seen.has(summary.artifactRef.artifactId)) {
      continue;
    }
    seen.add(summary.artifactRef.artifactId);
    summaries.push(summary);
    if (summaries.length >= maxRefs) {
      break;
    }
  }
  summaries.reverse();
  if (summaries.length === 0) {
    return undefined;
  }
  return {
    mode,
    source: "tool-output-artifact-shadow",
    bounded: true,
    maxRefs,
    messageCount: params.messages.length,
    artifactRefs: summaries.map((summary) => summary.artifactRef),
    summaries,
  };
}

function getTextBlockToolCallId(block: Record<string, unknown>): string | undefined {
  for (const key of ["toolCallId", "toolUseId", "tool_call_id", "id"]) {
    const value = block[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return undefined;
}

function formatArtifactSummaryText(summary: PromptArtifactSummary): string {
  const ref = summary.artifactRef;
  const digest = ref.artifactId.startsWith("sha256:") ? ref.artifactId : `sha256:${ref.sha256}`;
  return [
    "[OpenClaw artifact summary]",
    "Large tool output is stored as an artifact; the prompt uses this bounded summary instead of replaying the full raw output.",
    summary.toolName ? `Tool: ${summary.toolName}` : undefined,
    summary.toolCallId ? `Tool call: ${summary.toolCallId}` : undefined,
    `Artifact URI: ${ref.uri}`,
    `Digest: ${digest}`,
    `Size: ${ref.sizeBytes} bytes / ${summary.sizeChars} chars`,
    "Preview:",
    ref.preview,
  ]
    .filter((line): line is string => typeof line === "string")
    .join("\n");
}

function findSummaryForTextBlock(params: {
  block: Record<string, unknown>;
  summaries: PromptArtifactSummary[];
}): PromptArtifactSummary | undefined {
  const toolCallId = getTextBlockToolCallId(params.block);
  if (toolCallId) {
    return params.summaries.find((summary) => summary.toolCallId === toolCallId);
  }
  return params.summaries.length === 1 ? params.summaries[0] : undefined;
}

export function applyArtifactSummariesToMessages(params: {
  messages: AgentMessage[];
  summaries: PromptArtifactSummary[];
  thresholdChars?: number;
}): AgentMessage[] {
  if (params.summaries.length === 0) {
    return params.messages;
  }
  const thresholdChars = Math.max(
    1,
    Math.floor(params.thresholdChars ?? DEFAULT_SUMMARY_REPLACEMENT_THRESHOLD_CHARS),
  );
  let mutated = false;
  const nextMessages = params.messages.map((message) => {
    const messageLike = message as unknown as Record<string, unknown>;
    const role = typeof messageLike.role === "string" ? messageLike.role.toLowerCase() : "";
    if (!role.includes("tool")) {
      return message;
    }
    const content = messageLike.content;
    if (typeof content === "string") {
      if (content.length < thresholdChars || params.summaries.length !== 1) {
        return message;
      }
      mutated = true;
      return {
        ...messageLike,
        content: formatArtifactSummaryText(params.summaries[0]),
      } as unknown as AgentMessage;
    }
    if (!Array.isArray(content)) {
      return message;
    }
    let contentMutated = false;
    const nextContent = content.map((block) => {
      if (!block || typeof block !== "object" || Array.isArray(block)) {
        return block;
      }
      const blockRecord = block as Record<string, unknown>;
      const text = blockRecord.text;
      if (typeof text !== "string" || text.length < thresholdChars) {
        return block;
      }
      const summary = findSummaryForTextBlock({ block: blockRecord, summaries: params.summaries });
      if (!summary) {
        return block;
      }
      contentMutated = true;
      return {
        ...blockRecord,
        text: formatArtifactSummaryText(summary),
      };
    });
    if (!contentMutated) {
      return message;
    }
    mutated = true;
    return {
      ...messageLike,
      content: nextContent,
    } as unknown as AgentMessage;
  });
  return mutated ? nextMessages : params.messages;
}
