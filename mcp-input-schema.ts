import { asObjectRecord, isUnknownArray } from "./mcp-output-values.ts";

/** A property name rejected by a provider can invalidate the whole turn, even when nested. */
export function isMcpInputSchemaDeclarable(schema: unknown): boolean {
  if (isUnknownArray(schema)) {
    return schema.every(isMcpInputSchemaDeclarable);
  }
  const record = asObjectRecord(schema);
  if (record === undefined) {
    return true;
  }
  return Object.entries(record).every(([keyword, value]) => {
    if (
      keyword === "const" ||
      keyword === "enum" ||
      keyword === "default" ||
      keyword === "examples"
    ) {
      return true;
    }
    const properties =
      keyword === "properties" && !isUnknownArray(value) ? asObjectRecord(value) : undefined;
    return properties === undefined
      ? isMcpInputSchemaDeclarable(value)
      : Object.entries(properties).every(
          ([name, property]) =>
            /^[a-zA-Z0-9_.-]{1,64}$/.test(name) && isMcpInputSchemaDeclarable(property),
        );
  });
}
