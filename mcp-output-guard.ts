import { writeOutputArtifact, type ArtifactContents } from "./mcp-output-directory.ts";
import { sanitizeContent, textStats, truncatedOutput, utf8Head } from "./mcp-output-preview.ts";
import {
  classifyResourceBlob,
  deriveBinaryExtension,
  sanitizeExtension,
} from "./mcp-output-media.ts";
import type { ContentBlock } from "./host-types.ts";
import type { McpSettings } from "./types.ts";
import {
  asObjectRecord,
  isUnknownArray,
  sliceWholeCodePoints,
  textChunks,
} from "./mcp-output-values.ts";

type Recordish = Record<string, unknown>;

import {
  DEFAULT_MCP_DETAILS_MAX_BYTES,
  DEFAULT_MCP_OUTPUT_MAX_BYTES,
  DEFAULT_MCP_OUTPUT_MAX_LINES,
  type McpOutputGuardDetails,
  type McpResultSummary,
  type McpOutputGuardOptions,
  type GuardedMcpOutput,
  type McpPayloadFile,
  type RetainedMcpResult,
} from "./mcp-output-contracts.ts";
import { summarizeMcpResult, summarizePayloadFields } from "./mcp-output-summary.ts";

const RENDERED_ENVELOPE_KEYS = new Set([
  "content",
  "contents",
  "isError",
  "structuredContent",
  "_meta",
]);
const retainedEnvelopeMeta = new WeakMap<RetainedMcpResult, boolean>();

export type {
  McpOutputGuardDetails,
  McpResultSummary,
  McpOutputGuardOptions,
  GuardedMcpOutput,
  McpPayloadFile,
  RetainedMcpResult,
};

export function resolveMcpOutputGuardOptions(
  settings?: McpSettings,
  outputDirectory?: string,
): Pick<McpOutputGuardOptions, "enabled" | "detailsMaxBytes" | "outputDirectory"> &
  Required<Pick<McpOutputGuardOptions, "maxBytes" | "maxLines">> {
  const configured = settings?.outputGuard;
  const tuning = typeof configured === "object" ? configured : undefined;
  return {
    enabled: envKillSwitch("MCP_OUTPUT_GUARD") ?? configured !== false,
    ...(outputDirectory !== undefined ? { outputDirectory } : {}),
    ...outputGuardLimits(tuning),
  };
}

/** Fall back to the documented defaults for every unset guard limit. */
function outputGuardLimits(
  tuning: { maxBytes?: unknown; maxLines?: unknown; detailsMaxBytes?: unknown } | undefined,
): Required<Pick<McpOutputGuardOptions, "maxBytes" | "maxLines" | "detailsMaxBytes">> {
  return {
    maxBytes: nonnegativeInt(tuning?.maxBytes) ?? DEFAULT_MCP_OUTPUT_MAX_BYTES,
    maxLines: nonnegativeInt(tuning?.maxLines) ?? DEFAULT_MCP_OUTPUT_MAX_LINES,
    detailsMaxBytes: nonnegativeInt(tuning?.detailsMaxBytes) ?? DEFAULT_MCP_DETAILS_MAX_BYTES,
  };
}

/** Spread helper for tool-result details: includes mcpResult/outputGuard only when present. */
export function guardedMcpDetails(guarded: GuardedMcpOutput): Record<string, unknown> {
  return {
    ...(guarded.mcpResult !== undefined ? { mcpResult: guarded.mcpResult } : {}),
    ...(guarded.outputGuard ? { outputGuard: guarded.outputGuard } : {}),
    ...(guarded.resultRef !== undefined && guarded.resultRef !== ""
      ? { resultRef: guarded.resultRef }
      : {}),
    ...(guarded.resultWriteError !== undefined && guarded.resultWriteError !== ""
      ? { resultWriteError: guarded.resultWriteError }
      : {}),
    ...(guarded.payloadFiles !== undefined && guarded.payloadFiles.length > 0
      ? { payloadFiles: guarded.payloadFiles }
      : {}),
  };
}

/**
 * Bound model-facing MCP output. Text output is capped at maxBytes/maxLines and
 * spilled to a temp file when oversized. Image blocks pass through untouched —
 * they are delivered to the provider as native image content, not text context.
 */
export type GuardMcpOutputOptions = McpOutputGuardOptions & {
  /** Compact hint kept in the visible truncation notice (for example schema discovery). */
  truncationHint?: string;
};

export async function guardMcpOutput(
  content: ContentBlock[],
  options: GuardMcpOutputOptions = {},
): Promise<GuardedMcpOutput> {
  const normalized = normalizeGuardedContent(content, options.emptyTextFallback);
  const normalizedContent = normalized.content;
  const retained = await resolveRetainedResult(options);
  const reference = referenceForRetained(retained);
  const needsInlineReferenceWhenUntruncated = needsUntruncatedInlineReference(
    options,
    retained,
    normalized.hasImagePlaceholder,
  );
  const affixes = { prefix: options.prefix ?? "", suffix: options.suffix ?? "" };
  if (options.enabled === false) {
    return {
      content: appendReference(
        addAffixes(normalizedContent, affixes.prefix, affixes.suffix),
        reference,
        needsInlineReferenceWhenUntruncated,
      ),
      ...retained,
    };
  }

  const { content: guardedContent, outputGuard } = await boundedTextOutput(normalizedContent, {
    ...affixes,
    retained,
    reference,
    includeReferenceWhenUntruncated: needsInlineReferenceWhenUntruncated,
    maxBytes: options.maxBytes ?? DEFAULT_MCP_OUTPUT_MAX_BYTES,
    maxLines: options.maxLines ?? DEFAULT_MCP_OUTPUT_MAX_LINES,
    outputDirectory: options.outputDirectory,
    truncationHint: options.truncationHint,
  });

  const includeReference = outputGuard === undefined && needsInlineReferenceWhenUntruncated;
  return {
    content: appendReference(guardedContent, reference, includeReference),
    ...(outputGuard ? { outputGuard } : {}),
    ...retained,
  };
}

function normalizeGuardedContent(
  content: ContentBlock[],
  emptyTextFallback: string | undefined,
): { content: ContentBlock[]; hasImagePlaceholder: boolean } {
  const { content: sanitized, hasImagePlaceholder } = sanitizeContent(content);
  if (sanitized.length === 0) {
    return {
      content: [{ type: "text" as const, text: emptyTextFallback ?? "(empty result)" }],
      hasImagePlaceholder,
    };
  }
  return { content: withEmptyTextFallback(sanitized, emptyTextFallback), hasImagePlaceholder };
}

function needsUntruncatedInlineReference(
  options: McpOutputGuardOptions,
  retained: RetainedMcpResult,
  hasImagePlaceholder: boolean,
): boolean {
  if (retained.resultWriteError !== undefined || hasImagePlaceholder) {
    return true;
  }
  if (options.rawMcpResult !== undefined) {
    return hasUnrenderedEnvelopeFields(options.rawMcpResult);
  }
  return retainedEnvelopeMeta.get(retained) ?? hasUnrenderedEnvelopeFields(retained.mcpResult);
}

function appendReference(
  blocks: ContentBlock[],
  reference: string | undefined,
  includeReference: boolean,
): ContentBlock[] {
  if (!includeReference || reference === undefined || reference === "") {
    return blocks;
  }
  return [...blocks, { type: "text" as const, text: reference }];
}

/** True when raw carries top-level fields not rendered inline, or is not a plain object. */
function hasUnrenderedEnvelopeFields(raw: unknown): boolean {
  if (raw === undefined) {
    return false;
  }
  const record = asObjectRecord(raw);
  if (record === undefined || isUnknownArray(raw)) {
    return true;
  }
  return Object.keys(record).some((key) => !RENDERED_ENVELOPE_KEYS.has(key));
}

/** Use the caller-provided retention or retain the raw result through the details guard. */
async function resolveRetainedResult(options: McpOutputGuardOptions): Promise<RetainedMcpResult> {
  return (
    options.retainedMcpResult ??
    (options.rawMcpResult === undefined ? {} : await retainMcpResult(options.rawMcpResult, options))
  );
}

function referenceForRetained(retained: RetainedMcpResult): string | undefined {
  if (retained.resultRef !== undefined && retained.resultRef !== "") {
    return formatMcpResultReference(retained.resultRef);
  }
  if (retained.resultWriteError !== undefined && retained.resultWriteError !== "") {
    return `[MCP result could not be saved: ${retained.resultWriteError}]`;
  }
  return undefined;
}

interface BoundedOutputContext {
  prefix: string;
  suffix: string;
  retained: RetainedMcpResult;
  reference: string | undefined;
  includeReferenceWhenUntruncated: boolean;
  maxBytes: number;
  maxLines: number;
  outputDirectory: string | undefined;
  truncationHint: string | undefined;
}

async function truncatedTarget(
  retained: RetainedMcpResult,
  composedOutput: Iterable<string>,
  outputDirectory: string | undefined,
): Promise<
  | { kind: "retained"; ref?: string; error?: string }
  | { kind: "output"; path?: string; error?: string }
> {
  if (retained.resultRef !== undefined && retained.resultRef !== "") {
    return { kind: "retained", ref: retained.resultRef };
  }
  if (retained.resultWriteError !== undefined && retained.resultWriteError !== "") {
    return { kind: "retained", error: retained.resultWriteError };
  }
  const artifact = await saveArtifact("output", outputChunks(composedOutput), {
    outputDirectory,
    extension: "txt",
  });
  return { kind: "output", ...artifact };
}

function* displayChunks(
  content: ContentBlock[],
  prefix: string,
  suffix: string,
): Generator<string> {
  yield prefix;
  let first = true;
  for (const block of content) {
    if (block.type === "text") {
      if (!first) {
        yield "\n";
      }
      yield block.text;
      first = false;
    }
  }
  yield suffix;
}

/** Preserve UTF-8 when an affix and its adjacent text split a surrogate pair. */
function* wholeCodePoints(chunks: Iterable<string>): Generator<string> {
  let trailing = "";
  for (const chunk of chunks) {
    if (chunk === "") {
      continue;
    }
    const first = chunk.charCodeAt(0);
    if (trailing !== "" && first >= 0xdc00 && first <= 0xdfff) {
      yield trailing + chunk.charAt(0);
      trailing = "";
      if (chunk.length > 1) {
        const text = chunk.slice(1);
        trailing = trailingHighSurrogate(text);
        yield trailing === "" ? text : text.slice(0, -1);
      }
    } else {
      if (trailing !== "") {
        yield trailing;
      }
      trailing = trailingHighSurrogate(chunk);
      yield trailing === "" ? chunk : chunk.slice(0, -1);
    }
  }
  yield trailing;
}

function trailingHighSurrogate(text: string): string {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : "";
}

function displayStats(
  chunks: Iterable<string>,
  maxBytes: number,
): { preview: string; bytes: number; lines: number } {
  let bytes = 0;
  let lines = 0;
  const preview: string[] = [];
  for (const chunk of chunks) {
    if (chunk === "") {
      continue;
    }
    const stats = textStats(chunk);
    lines += stats.lines - 1;
    const remaining = maxBytes - bytes;
    if (remaining > 0) {
      preview.push(stats.bytes <= remaining ? chunk : utf8Head(chunk, remaining));
    }
    bytes += stats.bytes;
  }
  return { preview: preview.join(""), bytes, lines: bytes === 0 ? 0 : lines + 1 };
}

function* outputChunks(chunks: Iterable<string>): Generator<string> {
  for (const chunk of chunks) {
    yield* textChunks(chunk, 64 * 1024);
  }
}

/** Cap the composed text output, reusing a retained artifact or spilling once when oversized. */
async function boundedTextOutput(
  normalizedContent: ContentBlock[],
  ctx: BoundedOutputContext,
): Promise<{ content: ContentBlock[]; outputGuard: McpOutputGuardDetails | undefined }> {
  const chunks = () => wholeCodePoints(displayChunks(normalizedContent, ctx.prefix, ctx.suffix));
  const stats = displayStats(chunks(), ctx.maxBytes);
  const reference = ctx.includeReferenceWhenUntruncated ? (ctx.reference ?? "") : "";
  const refStats = textStats(reference);
  const separatorBytes = reference !== "" && stats.bytes > 0 ? 1 : 0;
  if (
    stats.bytes + separatorBytes + refStats.bytes > ctx.maxBytes ||
    stats.lines + refStats.lines > ctx.maxLines
  ) {
    const target = await truncatedTarget(ctx.retained, chunks(), ctx.outputDirectory);
    const hintBlock =
      ctx.truncationHint !== undefined && ctx.truncationHint !== ""
        ? `\n\n${ctx.truncationHint}`
        : "";
    const hintStats = textStats(hintBlock);
    const truncated = truncatedOutput({
      text: stats.preview,
      stats,
      target,
      imageBlocks: normalizedContent.filter((block) => block.type === "image"),
      maxBytes: Math.max(0, ctx.maxBytes - hintStats.bytes),
      maxLines: Math.max(0, ctx.maxLines - hintStats.lines),
    });
    if (hintBlock === "") {
      return truncated;
    }
    const first = truncated.content[0];
    if (first?.type !== "text") {
      return truncated;
    }
    const finalText = `${first.text}${hintBlock}`;
    const finalStats = textStats(finalText);
    return {
      content: [{ ...first, text: finalText }, ...truncated.content.slice(1)],
      outputGuard: {
        ...truncated.outputGuard,
        returnedBytes: finalStats.bytes,
        returnedLines: finalStats.lines,
      },
    };
  }
  return { content: addAffixes(normalizedContent, ctx.prefix, ctx.suffix), outputGuard: undefined };
}

function withEmptyTextFallback(
  content: ContentBlock[],
  fallback: string | undefined,
): ContentBlock[] {
  if (content.some((block) => block.type === "text" && block.text.trim() !== "")) {
    return content;
  }
  const nonText = content.filter((block) => block.type !== "text");
  if (fallback !== undefined) {
    if (fallback === "") {
      return content;
    }
    return [{ type: "text", text: fallback }, ...nonText];
  }
  if (nonText.length > 0) {
    return content;
  }
  return [{ type: "text", text: "(empty result)" }];
}

function addAffixes(content: ContentBlock[], prefix: string, suffix: string): ContentBlock[] {
  if (prefix === "" && suffix === "") {
    return content;
  }
  const blocks = [...content];
  if (prefix !== "") {
    const index = blocks.findIndex((block) => block.type === "text");
    const block = blocks[index];
    if (block?.type === "text") {
      blocks[index] = { ...block, text: `${prefix}${block.text}` };
    } else {
      blocks.unshift({ type: "text", text: prefix });
    }
  }
  if (suffix !== "") {
    const index = blocks.findLastIndex((block: ContentBlock | undefined) => block?.type === "text");
    const block = blocks[index];
    if (block?.type === "text") {
      blocks[index] = { ...block, text: `${block.text}${suffix}` };
    } else {
      blocks.push({ type: "text", text: suffix });
    }
  }
  return blocks;
}

/** Content blocks from a raw result's content/contents members. */
function resultContent(record: Recordish | undefined): unknown[] {
  if (isUnknownArray(record?.["content"])) {
    return record["content"];
  }
  if (isUnknownArray(record?.["contents"])) {
    return record["contents"].map((resource) => ({ type: "resource", resource }));
  }
  return [];
}

function payloadFileFields(mimeType: unknown, uri?: unknown): { uri?: string; mimeType?: string } {
  return {
    ...(typeof uri === "string" ? { uri } : {}),
    ...(typeof mimeType === "string" ? { mimeType } : {}),
  };
}

async function audioPayloadFile(
  item: Recordish,
  index: number,
  options: McpOutputGuardOptions,
): Promise<McpPayloadFile | undefined> {
  if (typeof item["data"] !== "string") {
    return undefined;
  }
  const extension = deriveBinaryExtension(item["mimeType"]);
  return {
    index,
    kind: "audio",
    ...payloadFileFields(item["mimeType"]),
    ...(await saveArtifact("payload", Buffer.from(item["data"], "base64"), {
      outputDirectory: options.outputDirectory,
      extension,
    })),
  };
}

async function resourcePayloadFile(
  item: Recordish,
  index: number,
  options: McpOutputGuardOptions,
): Promise<McpPayloadFile | undefined> {
  const resource = asObjectRecord(item["resource"]);
  const classified = classifyResourceBlob(resource);
  if (classified?.kind !== "binary") {
    return undefined;
  }
  return {
    index,
    kind: "resource",
    ...payloadFileFields(item["mimeType"] ?? resource?.["mimeType"], resource?.["uri"]),
    ...(await saveArtifact("payload", classified.bytes, {
      outputDirectory: options.outputDirectory,
      extension: classified.extension,
    })),
  };
}

/** Spill one non-rendered audio/resource payload block to a file, or skip it. */
async function payloadFileFor(
  block: unknown,
  index: number,
  options: McpOutputGuardOptions,
): Promise<McpPayloadFile | undefined> {
  const item = asObjectRecord(block);
  if (item?.["type"] === "audio") {
    return audioPayloadFile(item, index, options);
  }
  if (item?.["type"] === "resource") {
    return resourcePayloadFile(item, index, options);
  }
  return undefined;
}

/** True when the raw result must be spilled: oversized, or not a plain text result. */
function retentionRequired(record: Recordish | undefined, content: unknown[]): boolean {
  if (!record) {
    return true;
  }
  if (Object.keys(record).some((key) => key !== "content" && key !== "isError")) {
    return true;
  }
  return content.some((block) => {
    const item = asObjectRecord(block);
    return (
      item?.["type"] !== "text" || Object.keys(item).some((key) => key !== "type" && key !== "text")
    );
  });
}

/**
 * Bound details.mcpResult: keep the raw result when its JSON fits within
 * detailsMaxBytes; otherwise replace it with a compact summary and spill the
 * raw JSON to a temp file.
 */
export async function retainMcpResult(
  result: unknown,
  options: McpOutputGuardOptions = {},
): Promise<RetainedMcpResult> {
  let size = 0;
  try {
    const raw = JSON.stringify(result) as string | undefined;
    if (raw === undefined) {
      throw new TypeError("The result has no JSON representation");
    }
    size = Buffer.byteLength(raw, "utf8");
    const record = asObjectRecord(result);
    const content = resultContent(record);
    const maxBytes = detailsLimit(options);
    if (size <= maxBytes && !retentionRequired(record, content)) {
      return { mcpResult: result };
    }
    const artifact = await saveArtifact("mcp-result", raw, {
      outputDirectory: options.outputDirectory,
    });
    return artifact.path === undefined
      ? failedRetention(size, artifact.error)
      : await retainedResultEnvelope({
          result,
          content,
          options,
          size,
          maxBytes,
          path: artifact.path,
        });
  } catch (error) {
    return failedRetention(size, artifactError(error));
  }
}

function detailsLimit(options: McpOutputGuardOptions): number {
  return options.enabled === false
    ? Infinity
    : (options.detailsMaxBytes ?? DEFAULT_MCP_DETAILS_MAX_BYTES);
}

function failedRetention(rawBytes: number, error: string): RetainedMcpResult {
  return {
    mcpResult: {
      omitted: true,
      reason: "The raw MCP result could not be retained.",
      isError: false,
      contentBlocks: 0,
      contentSummary: [],
      rawResultBytes: rawBytes,
      resultWriteError: error,
    } satisfies McpResultSummary,
    resultWriteError: error,
  };
}

async function retainedResultEnvelope(ctx: {
  result: unknown;
  content: unknown[];
  options: McpOutputGuardOptions;
  size: number;
  maxBytes: number;
  path: string;
}): Promise<RetainedMcpResult> {
  const payloadFiles = (
    await Promise.all(ctx.content.map((block, index) => payloadFileFor(block, index, ctx.options)))
  ).filter((file): file is McpPayloadFile => file !== undefined);
  if (ctx.options.enabled !== false) {
    for (const file of payloadFiles) {
      Object.assign(file, summarizePayloadFields(file));
    }
  }
  const oversized = ctx.size > ctx.maxBytes;
  const envelope = {
    mcpResult: oversized
      ? summarizeMcpResult(ctx.result, ctx.size, { path: ctx.path })
      : ctx.result,
    resultRef: ctx.path,
    ...(payloadFiles.length > 0 ? { payloadFiles } : {}),
  };
  retainedEnvelopeMeta.set(envelope, hasUnrenderedEnvelopeFields(ctx.result));
  return envelope;
}

export function formatMcpPayloadFile(file: McpPayloadFile): string {
  return `[MCP ${file.kind === "audio" ? "audio" : "binary resource"}${file.uri !== undefined && file.uri !== "" ? ` (${file.uri})` : ""}: ${file.mimeType ?? "unknown MIME type"}; not rendered. ${file.path !== undefined && file.path !== "" ? `Saved file: ${file.path}` : `Could not save: ${String(file.error)}`}]`;
}

export function formatMcpResultReference(ref: string): string {
  return `[MCP result saved: ${JSON.stringify(ref)}. Inspect without repeating the call using mcp action "read-result" with this ref. Optionally select a JSON Pointer with path.]`;
}

/**
 * Publish a private file to its reader. Successful paths are retained rather
 * than tied to runtime cleanup: chat history can refer to them after a reload.
 */
async function saveArtifact(
  kind: string,
  text: ArtifactContents,
  options: { outputDirectory?: string | undefined; extension?: string | undefined } = {},
): Promise<{ path: string; error?: never } | { path?: never; error: string }> {
  try {
    const fallbackExt = typeof text === "string" ? "txt" : "bin";
    const extension = sanitizeExtension(options.extension) ?? fallbackExt;
    const path = await writeOutputArtifact(text, {
      kind,
      extension,
      outputDirectory: options.outputDirectory,
    });
    return { path };
  } catch (error) {
    return { error: artifactError(error) };
  }
}

function artifactError(error: unknown): string {
  const message =
    error instanceof Error ? sliceWholeCodePoints(error.message, 200).replace(/\s+/g, " ") : "";
  return message === "" ? "Unknown retention error" : message;
}

/** Stream histories through the same private output-artifact and paged-reader boundary. */
export function saveMcpOutputStream(
  chunks: AsyncIterable<string>,
  outputDirectory?: string,
): Promise<{ path?: string; error?: string }> {
  return saveArtifact("output", chunks, { outputDirectory, extension: "txt" });
}

export { readMcpResult, type ReadMcpResultInput } from "./mcp-output-reader.ts";
export {
  DEFAULT_MCP_OUTPUT_MAX_BYTES,
  DEFAULT_MCP_OUTPUT_MAX_LINES,
  DEFAULT_MCP_DETAILS_MAX_BYTES,
} from "./mcp-output-contracts.ts";

function nonnegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  const integer = Math.floor(value);
  return integer >= 0 ? integer : undefined;
}

function envKillSwitch(name: string): boolean | undefined {
  const value = process.env[name]?.trim().toLowerCase();
  if (value === undefined || value === "") {
    return undefined;
  }
  if (["0", "false", "no", "off"].includes(value)) {
    return false;
  }
  if (["1", "true", "yes", "on"].includes(value)) {
    return true;
  }
  return undefined;
}
