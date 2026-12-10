import { isMcpInputSchemaDeclarable } from "@earendil-works/pi-mcp";
import type { ServerEntry } from "./config-types.ts";
import { resolveToolExposure } from "./tool-names.ts";

export function isMcpToolDemoted(
  tool: { originalName: string; inputSchema?: unknown; resourceUri?: string | undefined },
  definition: ServerEntry | undefined,
): boolean {
  const exposure = resolveToolExposure(tool.originalName, definition?.toolExposure);
  return (
    (tool.resourceUri ?? "") === "" &&
    exposure !== "hidden" &&
    exposure !== "codemode" &&
    !isMcpInputSchemaDeclarable(tool.inputSchema)
  );
}

export function mcpSchemaDemotionNote(count: number): string {
  return `${count} ${count === 1 ? "tool uses" : "tools use"} codemode because providers reject their parameter names.`;
}
