import type { McpOutputGuardDetails } from "./mcp-output-contracts.ts";
import type { ContentBlock } from "./host-types.ts";
import { StringDecoder } from "node:string_decoder";
import {
  decodeUtf8Base64,
  isImageMimeType,
  isUtf8TextMimeType,
  normalizeMimeType,
} from "./mcp-output-media.ts";

type TruncatedArtifactTarget =
  | { kind: "retained"; ref?: string; error?: string }
  | { kind: "output"; path?: string; error?: string };

interface TruncatedOutputInput {
  text: string;
  stats: { bytes: number; lines: number };
  target: TruncatedArtifactTarget;
  imageBlocks: ContentBlock[];
  maxBytes: number;
  maxLines: number;
}

export function truncatedOutput({
  text,
  stats,
  target,
  imageBlocks,
  maxBytes,
  maxLines,
}: TruncatedOutputInput): { content: ContentBlock[]; outputGuard: McpOutputGuardDetails } {
  const notice = formatTruncationNotice(stats, target);
  const previewBudget = reserveBudget(maxBytes, maxLines, notice);
  // Preserve a partial final line within the byte budget before applying the line limit.
  const byteHead = utf8Head(text, previewBudget.maxBytes);
  const head = lineHead(byteHead, previewBudget.maxLines);
  const finalText = head === "" ? notice : `${head}\n\n${notice}`;
  const finalStats = textStats(finalText);
  return {
    content: [{ type: "text" as const, text: finalText }, ...imageBlocks],
    outputGuard: {
      truncated: true,
      originalBytes: stats.bytes,
      returnedBytes: finalStats.bytes,
      originalLines: stats.lines,
      returnedLines: finalStats.lines,
      ...(imageBlocks.length > 0 ? { imageBlocksPassedThrough: imageBlocks.length } : {}),
      ...targetDetails(target),
    },
  };
}

function targetDetails(
  target: TruncatedArtifactTarget,
): Pick<McpOutputGuardDetails, "fullOutputPath" | "writeError"> {
  if (target.kind === "retained") {
    return target.ref === undefined && target.error !== undefined
      ? { writeError: target.error }
      : {};
  }
  return {
    ...(target.path !== undefined ? { fullOutputPath: target.path } : {}),
    ...(target.error !== undefined ? { writeError: target.error } : {}),
  };
}

export function sanitizeContent(content: ContentBlock[]): {
  content: ContentBlock[];
  hasImagePlaceholder: boolean;
} {
  let hasImagePlaceholder = false;
  const sanitized = content.map((block): ContentBlock => {
    if (block.type !== "image") {
      return block;
    }
    const mimeType = normalizeMimeType(block.mimeType) ?? "image/png";
    const data = typeof block.data === "string" ? block.data.trim() : "";
    if (data === "") {
      hasImagePlaceholder = true;
      return {
        type: "text",
        text: `[Image not rendered: empty image data (${mimeType})]`,
      };
    }
    if (isImageMimeType(mimeType)) {
      return { ...block, mimeType };
    }
    if (isUtf8TextMimeType(block.mimeType)) {
      const text = decodeUtf8Base64(block.data);
      if (text !== undefined) {
        return { type: "text", text };
      }
    }
    hasImagePlaceholder = true;
    return {
      type: "text",
      text: `[Image not rendered: ${mimeType}]`,
    };
  });
  return { content: sanitized, hasImagePlaceholder };
}

function reserveBudget(
  maxBytes: number,
  maxLines: number,
  notice: string,
): { maxBytes: number; maxLines: number } {
  const noticeStats = textStats(`\n\n${notice}`);
  return {
    maxBytes: Math.max(0, maxBytes - noticeStats.bytes),
    maxLines: Math.max(0, maxLines - noticeStats.lines),
  };
}

function lineHead(text: string, maxLines: number): string {
  if (maxLines === 0) {
    return "";
  }
  let end = -1;
  for (let line = 0; line < maxLines; line++) {
    end = text.indexOf("\n", end + 1);
    if (end < 0) {
      return text;
    }
  }
  return text.slice(0, end);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes}B`;
  }
  const kb = bytes / 1024;
  return kb < 1024 ? `${kb.toFixed(1)}KB` : `${(kb / 1024).toFixed(1)}MB`;
}

function formatTruncationNotice(
  stats: { bytes: number; lines: number },
  target: TruncatedArtifactTarget,
): string {
  const base = `[MCP text output truncated: original ${stats.lines.toLocaleString()} lines / ${formatSize(stats.bytes)}.`;
  if (target.kind === "retained") {
    if (target.ref !== undefined && target.ref !== "") {
      return `${base} Full result saved: ${JSON.stringify(target.ref)}. Inspect without repeating the call using mcp action "read-result" with this ref (optional path, offset, limit).]`;
    }
    return `${base} Full result could not be saved: ${target.error ?? "unknown error"}]`;
  }
  if (target.path !== undefined && target.path !== "") {
    return `${base} Full text saved to: ${target.path} — use read with offset/limit or grep to inspect.]`;
  }
  return `${base} Full output could not be saved: ${target.error ?? "unknown error"}]`;
}

export function textStats(text: string): { bytes: number; lines: number } {
  let lines = text.length === 0 ? 0 : 1;
  for (let pos = text.indexOf("\n"); pos !== -1; pos = text.indexOf("\n", pos + 1)) {
    lines++;
  }
  return { bytes: byteLength(text), lines };
}

/** Slice before encoding: no UTF-8 code point needs fewer bytes than UTF-16 units. */
export function utf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  let end = Math.min(text.length, maxBytes);
  if (end < text.length && (text.codePointAt(end - 1) ?? 0) > 0xffff) {
    end++;
  }
  return new StringDecoder("utf8").write(Buffer.from(text.slice(0, end)).subarray(0, maxBytes));
}

export function utf8CodePointBytes(codePoint: number): number {
  if (codePoint <= 0x7f) {
    return 1;
  }
  if (codePoint <= 0x7ff) {
    return 2;
  }
  if (codePoint <= 0xffff) {
    return 3;
  }
  return 4;
}

export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
