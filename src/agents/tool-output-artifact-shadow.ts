import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { SessionManager } from "@mariozechner/pi-coding-agent";
import { emitDiagnosticEvent } from "../infra/diagnostic-events.js";

const TOOL_OUTPUT_ARTIFACT_SHADOW_ENV = "OPENCLAW_TOOL_OUTPUT_ARTIFACT_SHADOW";
const DEFAULT_MIN_SHADOW_CHARS = 60_000;
const PREVIEW_CHARS = 500;

type ToolOutputArtifactProducer = {
  toolCallId?: string;
  toolName?: string;
  isSynthetic?: boolean;
};

type ToolOutputArtifactRef = {
  kind: "text";
  digest: string;
  sizeBytes: number;
  sizeChars: number;
  preview: string;
  path: string;
  manifestPath: string;
  producer: ToolOutputArtifactProducer;
};

function isShadowEnabled(): boolean {
  const raw = process.env[TOOL_OUTPUT_ARTIFACT_SHADOW_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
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
  return path.join(os.tmpdir(), "openclaw-tool-output-artifacts", sanitizePathToken(sessionId));
}

function extractTextToolOutput(message: AgentMessage): string | null {
  if ((message as { role?: unknown }).role !== "toolResult") {
    return null;
  }
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return null;
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const text = (block as { text?: unknown }).text;
    if (typeof text === "string") {
      parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

export function maybeShadowWriteToolOutputArtifact(params: {
  sessionManager: SessionManager;
  message: AgentMessage;
  producer: ToolOutputArtifactProducer;
}): ToolOutputArtifactRef | undefined {
  if (!isShadowEnabled()) {
    return undefined;
  }
  const text = extractTextToolOutput(params.message);
  if (!text || text.length < DEFAULT_MIN_SHADOW_CHARS) {
    return undefined;
  }

  try {
    const sizeBytes = Buffer.byteLength(text, "utf8");
    const digestHex = createHash("sha256").update(text).digest("hex");
    const digest = `sha256:${digestHex}`;
    const root = resolveArtifactRoot(params.sessionManager);
    fs.mkdirSync(root, { recursive: true });

    const artifactPath = path.join(root, `${digestHex}.txt`);
    fs.writeFileSync(artifactPath, text, "utf8");

    const manifestPath = path.join(root, "manifest.jsonl");
    const ref: ToolOutputArtifactRef = {
      kind: "text",
      digest,
      sizeBytes,
      sizeChars: text.length,
      preview: text.slice(0, PREVIEW_CHARS),
      path: artifactPath,
      manifestPath,
      producer: {
        ...params.producer,
        isSynthetic: params.producer.isSynthetic === true,
      },
    };
    fs.appendFileSync(manifestPath, `${JSON.stringify(ref)}\n`, "utf8");

    emitDiagnosticEvent({
      type: "tool.output.artifact_shadow",
      kind: ref.kind,
      digest: ref.digest,
      sizeBytes: ref.sizeBytes,
      sizeChars: ref.sizeChars,
      preview: ref.preview,
      artifactPath,
      manifestPath,
      toolCallId: params.producer.toolCallId,
      toolName: params.producer.toolName,
      isSynthetic: params.producer.isSynthetic === true,
    });

    return ref;
  } catch (err) {
    console.warn(
      `[tool-output-artifact-shadow] failed to shadow-write tool output artifact: ${String(err)}`,
    );
    return undefined;
  }
}
