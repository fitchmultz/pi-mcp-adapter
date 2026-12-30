import type { McpSettings } from "./config-types.ts";
import {
  ensurePrivateOutputDirectory,
  toDurableContentBlocks,
  toStrictJsonValue,
} from "./durable-listings.ts";
import type {
  DurableContentBlock,
  DurableJsonValue,
  DurableToolExecutionResult,
} from "./durable-types.ts";
import {
  guardMcpOutput,
  guardedMcpDetails,
  readMcpResult,
  resolveMcpOutputGuardOptions,
  retainMcpResult,
} from "./mcp-output-guard.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import { renderMcpResultContent } from "./tool-registrar.ts";

export function durableTextResult(
  text: string,
  details?: Record<string, unknown>,
  isError = false,
): DurableToolExecutionResult {
  return {
    output: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
    ...(details !== undefined ? { details: toStrictJsonValue(details) } : {}),
  };
}

function tryParseJsonText(blocks: readonly DurableContentBlock[]): DurableJsonValue | undefined {
  for (const block of blocks) {
    if (block.type !== "text") {
      continue;
    }
    const trimmed = block.text.trim();
    if (trimmed === "") {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return toStrictJsonValue(parsed);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function extractStructuredOutput(
  rawResult: Record<string, unknown>,
  outputBlocks: readonly DurableContentBlock[],
  hasOutputSchema: boolean,
  preserveStructuredContent: boolean,
  isError: boolean,
): { readonly structuredOutput?: DurableJsonValue; readonly missingStructured: boolean } {
  if (isError) {
    return { missingStructured: false };
  }
  if (rawResult["structuredContent"] !== undefined) {
    return hasOutputSchema || preserveStructuredContent
      ? {
          structuredOutput: toStrictJsonValue(rawResult["structuredContent"]),
          missingStructured: false,
        }
      : { missingStructured: false };
  }
  if (!hasOutputSchema) {
    return { missingStructured: false };
  }
  const parsed = tryParseJsonText(outputBlocks);
  if (parsed !== undefined) {
    return { structuredOutput: parsed, missingStructured: false };
  }
  return { missingStructured: true };
}

export async function formatDurableToolCallOutcome(options: {
  readonly serverName: string;
  readonly toolName: string;
  readonly hasOutputSchema: boolean;
  readonly preserveStructuredContent?: boolean;
  readonly raw: unknown;
  readonly settings: McpSettings | undefined;
  readonly outputDirectory: string;
  readonly ownsOutputDirectory?: boolean;
}): Promise<DurableToolExecutionResult> {
  const {
    serverName,
    toolName,
    hasOutputSchema,
    preserveStructuredContent = false,
    raw,
    settings,
    outputDirectory,
    ownsOutputDirectory = false,
  } = options;
  const rawRecord = asObjectRecord(raw) ?? {};
  const isError = rawRecord["isError"] === true;
  const dir = ensurePrivateOutputDirectory(outputDirectory, ownsOutputDirectory);
  const guardOpts = resolveMcpOutputGuardOptions(settings, dir);
  const retained = await retainMcpResult(rawRecord, guardOpts);
  const rendered = renderMcpResultContent(rawRecord, retained.payloadFiles);
  const guarded = await guardMcpOutput(rendered, {
    ...guardOpts,
    retainedMcpResult: retained,
    emptyTextFallback: "(empty tool response)",
  });
  const output = toDurableContentBlocks(guarded.content);
  const structured = extractStructuredOutput(
    rawRecord,
    rendered,
    hasOutputSchema,
    preserveStructuredContent,
    isError,
  );
  const finalIsError = isError || structured.missingStructured;
  const details = toStrictJsonValue({
    server: serverName,
    tool: toolName,
    ...guardedMcpDetails(guarded),
  });
  return {
    output,
    ...(structured.structuredOutput !== undefined
      ? { structuredOutput: structured.structuredOutput }
      : {}),
    ...(finalIsError ? { isError: true } : {}),
    ...(structured.missingStructured
      ? {
          diagnostics: [
            {
              severity: "error" as const,
              code: "missing_structured_output",
              message: `MCP tool "${toolName}" declared outputSchema but returned no structuredContent.`,
            },
          ],
        }
      : {}),
    details,
  };
}

export async function readDurableSavedResult(
  args: Record<string, unknown>,
  settings: McpSettings | undefined,
  outputDirectory: string,
  ownsOutputDirectory = false,
): Promise<DurableToolExecutionResult> {
  const outputDir = ensurePrivateOutputDirectory(outputDirectory, ownsOutputDirectory);
  const readRes = await readMcpResult(args, resolveMcpOutputGuardOptions(settings, outputDir));
  const failed = "isError" in readRes && readRes.isError;
  const structuredOutput =
    !failed && "structuredContent" in readRes
      ? toStrictJsonValue(readRes.structuredContent)
      : undefined;
  return {
    output: toDurableContentBlocks(readRes.content),
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
    ...(failed ? { isError: true } : {}),
    details: toStrictJsonValue(readRes.details),
  };
}

export async function formatDurableResourceOutcome(options: {
  readonly server: string;
  readonly uri: string;
  readonly raw: unknown;
  readonly settings: McpSettings | undefined;
  readonly outputDirectory: string;
  readonly ownsOutputDirectory?: boolean;
}): Promise<DurableToolExecutionResult> {
  const { server, uri, raw, settings, outputDirectory, ownsOutputDirectory = false } = options;
  const rawRecord = asObjectRecord(raw) ?? {};
  const dir = ensurePrivateOutputDirectory(outputDirectory, ownsOutputDirectory);
  const guardOpts = resolveMcpOutputGuardOptions(settings, dir);
  const retained = await retainMcpResult(rawRecord, guardOpts);
  const rendered = renderMcpResultContent(rawRecord, retained.payloadFiles);
  const guarded = await guardMcpOutput(rendered, {
    ...guardOpts,
    retainedMcpResult: retained,
    emptyTextFallback: "(empty resource)",
  });
  return {
    output: toDurableContentBlocks(guarded.content),
    details: toStrictJsonValue({ server, uri, ...guardedMcpDetails(guarded) }),
  };
}
