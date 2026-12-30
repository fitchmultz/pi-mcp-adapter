import { asObjectRecord } from "./mcp-output-values.ts";

export function normalizeDurableInputSchema(schema: unknown): Record<string, unknown> {
  const record = Array.isArray(schema) ? {} : (asObjectRecord(schema) ?? {});
  return { properties: {}, ...record, type: record["type"] ?? "object" };
}

export function isDurableToolSchemaDeclarable(schema: unknown): boolean {
  if (Array.isArray(schema)) {
    return schema.every(isDurableToolSchemaDeclarable);
  }
  return Object.entries(asObjectRecord(schema) ?? {}).every(([key, value]) => {
    if (["enum", "const", "examples", "default"].includes(key)) {
      return true;
    }
    const properties =
      key === "properties" && !Array.isArray(value) ? asObjectRecord(value) : undefined;
    return properties
      ? Object.entries(properties).every(
          ([name, property]) =>
            /^[a-zA-Z0-9_.-]{1,64}$/.test(name) && isDurableToolSchemaDeclarable(property),
        )
      : isDurableToolSchemaDeclarable(value);
  });
}
