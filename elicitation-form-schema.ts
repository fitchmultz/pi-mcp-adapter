import type { ElicitRequestFormParams, JsonSchemaType } from "@modelcontextprotocol/client";
export type FormProperty = ElicitRequestFormParams["requestedSchema"]["properties"][string];

export function stringOneOf(
  schema: Extract<FormProperty, { type: "string" }>,
): Extract<FormProperty, { oneOf: unknown }>["oneOf"] | undefined {
  if (!("oneOf" in schema)) {
    return undefined;
  }
  const oneOf: Extract<FormProperty, { oneOf: unknown }>["oneOf"] | undefined = schema.oneOf;
  return oneOf;
}

export function stringEnum(
  schema: Extract<FormProperty, { type: "string" }>,
): readonly string[] | undefined {
  if (!("enum" in schema)) {
    return undefined;
  }
  const values: readonly string[] | undefined = schema.enum;
  return values;
}

// SDK elicitation schemas allow explicitly undefined optional fields; the validator's
// JSON Schema interface represents absent values by omission.
export function validationProperty(schema: FormProperty): JsonSchemaType {
  const { title, description, default: defaultValue, ...constraints } = schema;
  const entries: Array<[string, unknown]> = Object.entries(schema);
  const extra = Object.fromEntries(entries.filter(([, value]) => value !== undefined));
  const base = {
    ...extra,
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(defaultValue !== undefined ? { default: defaultValue } : {}),
  };
  switch (constraints.type) {
    case "boolean":
      return { type: "boolean", ...base };
    case "string":
      return { ...stringConstraints(constraints), ...base };
    case "number":
    case "integer":
      return {
        type: constraints.type,
        ...base,
        ...(constraints.minimum !== undefined ? { minimum: constraints.minimum } : {}),
        ...(constraints.maximum !== undefined ? { maximum: constraints.maximum } : {}),
      };
    case "array":
      return {
        type: "array",
        ...base,
        items: constraints.items,
        ...(constraints.minItems !== undefined ? { minItems: constraints.minItems } : {}),
        ...(constraints.maxItems !== undefined ? { maxItems: constraints.maxItems } : {}),
      };
  }
}

function stringConstraints(schema: Extract<FormProperty, { type: "string" }>): JsonSchemaType {
  const oneOf = stringOneOf(schema);
  if (oneOf !== undefined) {
    return { type: "string", oneOf };
  }
  const enumValues = stringEnum(schema);
  if (enumValues !== undefined) {
    return {
      type: "string",
      enum: enumValues,
      ...("enumNames" in schema && schema.enumNames !== undefined
        ? { enumNames: schema.enumNames }
        : {}),
    };
  }
  return {
    type: "string",
    ...("minLength" in schema && schema.minLength !== undefined
      ? { minLength: schema.minLength }
      : {}),
    ...("maxLength" in schema && schema.maxLength !== undefined
      ? { maxLength: schema.maxLength }
      : {}),
    ...("format" in schema && schema.format !== undefined ? { format: schema.format } : {}),
  };
}
