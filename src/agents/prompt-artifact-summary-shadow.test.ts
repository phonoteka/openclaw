import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyArtifactSummariesToMessages,
  readPromptArtifactSummaryShadowContext,
} from "./prompt-artifact-summary-shadow.js";

const originalFlag = process.env.OPENCLAW_PROMPT_ARTIFACT_SUMMARY_SHADOW;
const originalUseFlag = process.env.OPENCLAW_PROMPT_USE_ARTIFACT_SUMMARY;
const originalStrictFlag = process.env.OPENCLAW_PROMPT_ARTIFACT_SUMMARY_STRICT;

describe("prompt artifact summary shadow", () => {
  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env.OPENCLAW_PROMPT_ARTIFACT_SUMMARY_SHADOW;
    } else {
      process.env.OPENCLAW_PROMPT_ARTIFACT_SUMMARY_SHADOW = originalFlag;
    }
    if (originalUseFlag === undefined) {
      delete process.env.OPENCLAW_PROMPT_USE_ARTIFACT_SUMMARY;
    } else {
      process.env.OPENCLAW_PROMPT_USE_ARTIFACT_SUMMARY = originalUseFlag;
    }
    if (originalStrictFlag === undefined) {
      delete process.env.OPENCLAW_PROMPT_ARTIFACT_SUMMARY_STRICT;
    } else {
      process.env.OPENCLAW_PROMPT_ARTIFACT_SUMMARY_STRICT = originalStrictFlag;
    }
  });

  it("returns bounded schema-shaped artifact refs without mutating legacy messages", async () => {
    process.env.OPENCLAW_PROMPT_ARTIFACT_SUMMARY_SHADOW = "1";
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-prompt-artifacts-"));
    try {
      const artifactRoot = path.join(tmp, "tool-output-artifacts");
      await fs.mkdir(artifactRoot, { recursive: true });
      const sha256 = "a".repeat(64);
      const artifactPath = path.join(artifactRoot, `${sha256}.txt`);
      await fs.writeFile(artifactPath, `large output\n${"x".repeat(5_000)}`, "utf8");
      await fs.writeFile(
        path.join(artifactRoot, "manifest.jsonl"),
        `${JSON.stringify({
          kind: "text",
          digest: `sha256:${sha256}`,
          sizeBytes: 5_013,
          sizeChars: 5_013,
          preview: `large output\n${"p".repeat(3_000)}`,
          path: artifactPath,
          manifestPath: path.join(artifactRoot, "manifest.jsonl"),
          producer: { toolCallId: "call_123", toolName: "read", isSynthetic: false },
        })}\n`,
        "utf8",
      );

      const messages = [{ role: "toolResult", content: [{ type: "text", text: "legacy raw" }] }];
      const sm = SessionManager.inMemory();
      (sm as unknown as { getSessionDir: () => string }).getSessionDir = () => tmp;

      const context = await readPromptArtifactSummaryShadowContext({
        sessionManager: sm,
        messages: messages as never,
      });

      expect(messages[0]?.content).toEqual([{ type: "text", text: "legacy raw" }]);
      expect(context).toMatchObject({
        mode: "observe",
        artifactRefs: [
          {
            artifactId: `sha256:${sha256}`,
            uri: `file://${artifactPath}`,
            kind: "tool-output",
            contentType: "text/plain",
            sizeBytes: 5_013,
            sha256,
            producerEventId: "call_123",
            retentionClass: "session",
          },
        ],
      });
      expect(context?.artifactRefs[0]?.preview.length).toBeLessThanOrEqual(2_000);
      expect(context?.summaries[0]).toMatchObject({
        toolName: "read",
        sizeChars: 5_013,
        isSynthetic: false,
      });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("prefers bounded artifact summary over raw-large tool output in model input behind flag", async () => {
    process.env.OPENCLAW_PROMPT_USE_ARTIFACT_SUMMARY = "1";
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-prompt-artifacts-use-"));
    try {
      const artifactRoot = path.join(tmp, "tool-output-artifacts");
      await fs.mkdir(artifactRoot, { recursive: true });
      const sha256 = "b".repeat(64);
      const artifactPath = path.join(artifactRoot, `${sha256}.txt`);
      const rawLargeOutput = `RAW-LARGE-START\n${"z".repeat(20_000)}\nRAW-LARGE-END`;
      await fs.writeFile(artifactPath, rawLargeOutput, "utf8");
      await fs.writeFile(
        path.join(artifactRoot, "manifest.jsonl"),
        `${JSON.stringify({
          kind: "text",
          digest: `sha256:${sha256}`,
          sizeBytes: rawLargeOutput.length,
          sizeChars: rawLargeOutput.length,
          preview: "RAW-LARGE-START\nbounded preview only",
          path: artifactPath,
          manifestPath: path.join(artifactRoot, "manifest.jsonl"),
          producer: { toolCallId: "call_large", toolName: "read", isSynthetic: false },
        })}\n`,
        "utf8",
      );
      const messages = [
        {
          role: "toolResult",
          content: [{ type: "text", text: rawLargeOutput, toolCallId: "call_large" }],
        },
      ];
      const sm = SessionManager.inMemory();
      (sm as unknown as { getSessionDir: () => string }).getSessionDir = () => tmp;

      const context = await readPromptArtifactSummaryShadowContext({
        sessionManager: sm,
        messages: messages as never,
      });
      const modelMessages = applyArtifactSummariesToMessages({
        messages: messages as never,
        summaries: context?.summaries ?? [],
      });

      expect(messages[0]?.content[0]?.text).toBe(rawLargeOutput);
      const modelInputText = JSON.stringify(modelMessages);
      expect(modelInputText).toContain(`sha256:${sha256}`);
      expect(modelInputText).toContain(`file://${artifactPath}`);
      expect(modelInputText).toContain("bounded preview only");
      expect(modelInputText).not.toContain("RAW-LARGE-END");
      expect(modelInputText.length).toBeLessThan(rawLargeOutput.length / 2);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("uses strict artifact summaries for follow-up and post-compaction replay prompts", async () => {
    process.env.OPENCLAW_PROMPT_ARTIFACT_SUMMARY_STRICT = "1";
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-prompt-artifacts-strict-"));
    try {
      const artifactRoot = path.join(tmp, "tool-output-artifacts");
      await fs.mkdir(artifactRoot, { recursive: true });
      const sha256 = "c".repeat(64);
      const artifactPath = path.join(artifactRoot, `${sha256}.txt`);
      const rawLargeOutput = `POST-COMPACTION-RAW-START\n${"r".repeat(24_000)}\nPOST-COMPACTION-RAW-END`;
      await fs.writeFile(artifactPath, rawLargeOutput, "utf8");
      await fs.writeFile(
        path.join(artifactRoot, "manifest.jsonl"),
        `${JSON.stringify({
          kind: "text",
          digest: `sha256:${sha256}`,
          sizeBytes: rawLargeOutput.length,
          sizeChars: rawLargeOutput.length,
          preview: "POST-COMPACTION-RAW-START\nstrict bounded preview",
          path: artifactPath,
          manifestPath: path.join(artifactRoot, "manifest.jsonl"),
          producer: { toolCallId: "call_retry_large", toolName: "exec", isSynthetic: false },
        })}\n`,
        "utf8",
      );
      const messages = [
        {
          role: "toolResult",
          content: [{ type: "text", text: rawLargeOutput, toolCallId: "call_retry_large" }],
        },
      ];
      const sm = SessionManager.inMemory();
      (sm as unknown as { getSessionDir: () => string }).getSessionDir = () => tmp;

      const context = await readPromptArtifactSummaryShadowContext({
        sessionManager: sm,
        messages: messages as never,
      });
      const modelMessages = applyArtifactSummariesToMessages({
        messages: messages as never,
        summaries: context?.summaries ?? [],
      });

      expect(context?.mode).toBe("enforce");
      const modelInputText = JSON.stringify(modelMessages);
      expect(modelInputText).toContain(`sha256:${sha256}`);
      expect(modelInputText).toContain(`file://${artifactPath}`);
      expect(modelInputText).toContain("strict bounded preview");
      expect(modelInputText).not.toContain("POST-COMPACTION-RAW-END");
      expect(modelInputText.length).toBeLessThan(rawLargeOutput.length / 2);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
