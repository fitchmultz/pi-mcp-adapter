// mcp-output-summary.ts - Compact summaries that replace oversized raw MCP results.
import { byteLength, textStats } from "./mcp-output-preview.ts";
import type { McpPayloadFile, McpResultSummary } from "./mcp-output-contracts.ts";
import { asObjectRecord, isUnknownArray, sliceWholeCodePoints } from "./mcp-output-values.ts";

const CONTENT_SUMMARY_LIMIT = 20;
const KEY_PREVIEW_LIMIT = 20;
const KEY_MAX_CHARS = 120;

type Recordish = Record<string, unknown>;

export function summarizeMcpResult(
  result: unknown,
  rawBytes: number,
  artifact: { path?: string; error?: string },
): McpResultSummary {
  const { path: fullResultPath, error: resultWriteError } = artifact;
  const record = asObjectRecord(result);
  let content: unknown[] = [];
  if (isUnknownArray(record?.["content"])) {
    content = record["content"];
  } else if (isUnknownArray(record?.["contents"])) {
    content = record["contents"].map((resource) => ({ type: "resource", resource }));
  }
  const summary: McpResultSummary = {
    omitted: true,
    reason:
      "Raw MCP result exceeded the details size limit and was replaced with this summary to keep session context bounded.",
    isError: record?.["isError"] === true,
    contentBlocks: content.length,
    contentSummary: summarizeContent(content),
    rawResultBytes: rawBytes,
    ...(fullResultPath !== undefined ? { fullResultPath } : {}),
    ...(resultWriteError !== undefined ? { resultWriteError } : {}),
  };

  if (!record) {
    return summary;
  }
  return { ...summary, ...summarizeRecordExtras(record) };
}

/** Summarize optional structuredContent/_meta/extra fields. */
function summarizeRecordExtras(
  record: Recordish,
): Pick<McpResultSummary, "structuredContentSummary" | "meta" | "extraFields"> {
  const structuredContentSummary =
    "structuredContent" in record ? summarizeValue(record["structuredContent"]) : undefined;
  const meta = "_meta" in record ? summarizeValue(record["_meta"]) : undefined;
  const extraFields = summarizeExtraFields(record);
  return {
    ...(structuredContentSummary !== undefined ? { structuredContentSummary } : {}),
    ...(meta !== undefined ? { meta } : {}),
    ...(extraFields.length > 0 ? { extraFields } : {}),
  };
}

/** Non-standard top-level keys, previewed compactly. */
function summarizeExtraFields(record: Recordish): Array<Record<string, unknown>> {
  const standard = new Set(["content", "contents", "isError", "structuredContent", "_meta"]);
  return Object.keys(record)
    .filter((key) => !standard.has(key))
    .slice(0, KEY_PREVIEW_LIMIT)
    .map((key) => {
      const field: Record<string, unknown> = {
        key: truncateKey(key),
        type: typeof record[key],
      };
      const estimated = estimatedBytesField(record[key]);
      if (estimated.estimatedBytes !== undefined) {
        field["estimatedBytes"] = estimated.estimatedBytes;
      }
      field["omitted"] = true;
      return field;
    });
}

function summarizeContent(content: unknown[]): Array<Record<string, unknown>> {
  const summaries: Array<Record<string, unknown>> = content
    .slice(0, CONTENT_SUMMARY_LIMIT)
    .map((block) => {
      const record = asObjectRecord(block);
      if (!record) {
        return { type: typeof block, omitted: true };
      }
      if (record["type"] === "text") {
        const text = typeof record["text"] === "string" ? record["text"] : "";
        const stats = textStats(text);
        return {
          type: "text",
          bytes: stats.bytes,
          lines: stats.lines,
          textOmitted: true,
        };
      }
      if (record["type"] === "image") {
        const data = typeof record["data"] === "string" ? record["data"] : "";
        return {
          type: "image",
          mimeType:
            typeof record["mimeType"] === "string" ? truncateKey(record["mimeType"]) : undefined,
          dataBytes: byteLength(data),
          dataOmitted: true,
        };
      }
      if (record["type"] === "resource") {
        return summarizeResource(record["resource"]);
      }
      const summary: Record<string, unknown> = {
        type: typeof record["type"] === "string" ? record["type"] : "unknown",
      };
      const estimated = estimatedBytesField(record);
      if (estimated.estimatedBytes !== undefined) {
        summary["estimatedBytes"] = estimated.estimatedBytes;
      }
      summary["omitted"] = true;
      return summary;
    });
  if (content.length > CONTENT_SUMMARY_LIMIT) {
    summaries.push({ type: "omitted", count: content.length - CONTENT_SUMMARY_LIMIT });
  }
  return summaries;
}

type PayloadPreview = Pick<McpPayloadFile, "uri" | "mimeType" | "uriOmitted" | "mimeTypeOmitted">;

export function summarizePayloadFields(payload: {
  uri?: unknown;
  mimeType?: unknown;
}): PayloadPreview {
  const summary: PayloadPreview = {};
  for (const field of ["uri", "mimeType"] as const) {
    const text = payload[field];
    if (typeof text === "string") {
      summary[field] = truncateKey(text);
      if (summary[field] !== text) {
        summary[`${field}Omitted`] = true;
      }
    }
  }
  return summary;
}

function summarizeResource(value: unknown): Record<string, unknown> {
  const resource = asObjectRecord(value);
  const summary = { type: "resource", ...summarizePayloadFields(resource ?? {}) };
  if (typeof resource?.["text"] === "string") {
    const stats = textStats(resource["text"]);
    return {
      ...summary,
      bytes: stats.bytes,
      lines: stats.lines,
      textOmitted: true,
    };
  }
  if (typeof resource?.["blob"] === "string") {
    return {
      ...summary,
      blobBytes: byteLength(resource["blob"]),
      blobOmitted: true,
    };
  }
  return {
    ...summary,
    ...estimatedBytesField(resource),
    omitted: true,
  };
}

function summarizeValue(value: unknown): Record<string, unknown> {
  const record = asObjectRecord(value);
  if (!record) {
    return {
      type: value === null ? "null" : typeof value,
      ...estimatedBytesField(value),
      omitted: true,
    };
  }
  const keys = Object.keys(record);
  return {
    type: Array.isArray(value) ? "array" : "object",
    ...estimatedBytesField(value),
    keyCount: keys.length,
    keysPreview: keys.slice(0, KEY_PREVIEW_LIMIT).map(truncateKey),
    omitted: true,
  };
}

function estimatedBytesField(value: unknown): { estimatedBytes?: number } {
  const bytes = estimateValueBytes(value);
  return bytes === undefined ? {} : { estimatedBytes: bytes };
}

/** Byte size of a primitive leaf, or undefined when value is composite. */
function primitiveValueBytes(value: unknown): number | undefined {
  if (typeof value === "string") {
    return byteLength(value);
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return byteLength(String(value));
  }
  return undefined;
}

function estimateValueBytes(value: unknown, depth = 0): number | undefined {
  if (value === null || value === undefined) {
    return 0;
  }
  const primitiveBytes = primitiveValueBytes(value);
  if (primitiveBytes !== undefined) {
    return primitiveBytes;
  }
  const record = asObjectRecord(value);
  if (!record) {
    return undefined;
  }
  if (depth >= 2) {
    return undefined;
  }
  const values = isUnknownArray(value)
    ? value.slice(0, KEY_PREVIEW_LIMIT)
    : Object.values(record).slice(0, KEY_PREVIEW_LIMIT);
  let total = 0;
  for (const item of values) {
    const bytes = estimateValueBytes(item, depth + 1);
    if (bytes === undefined) {
      return undefined;
    }
    total += bytes;
  }
  return total;
}

function truncateKey(key: string): string {
  return key.length <= KEY_MAX_CHARS ? key : `${sliceWholeCodePoints(key, KEY_MAX_CHARS - 1)}…`;
}
