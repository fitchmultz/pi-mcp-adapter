import { isMcpInputSchemaDeclarable } from "@earendil-works/pi-mcp";
import { isFrozenMetadata } from "./metadata-freeze.ts";
import type { ServerEntry } from "./config-types.ts";
import { resolveToolExposure } from "./tool-names.ts";

const declarable = new WeakMap<object, boolean>();

function canDeclare(schema: unknown): boolean {
  if (typeof schema !== "object" || schema === null || !isFrozenMetadata(schema)) {
    return isMcpInputSchemaDeclarable(schema);
  }
  const known = declarable.get(schema);
  if (known !== undefined) {
    return known;
  }
  const result = isMcpInputSchemaDeclarable(schema);
  declarable.set(schema, result);
  return result;
}

export function isMcpToolDemoted(
  tool: { originalName: string; inputSchema?: unknown; resourceUri?: string | undefined },
  definition: ServerEntry | undefined,
): boolean {
  const exposure = resolveToolExposure(tool.originalName, definition?.toolExposure);
  return (
    (tool.resourceUri ?? "") === "" &&
    exposure !== "hidden" &&
    exposure !== "codemode" &&
    !canDeclare(tool.inputSchema)
  );
}

export function mcpSchemaDemotionNote(count: number): string {
  return `${count} ${count === 1 ? "tool uses" : "tools use"} codemode because providers reject their parameter names.`;
}
