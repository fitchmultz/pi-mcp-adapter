import type { ExtensionInputComponent } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalText } from "./utils.ts";
import type { ElicitRequestFormParams } from "@modelcontextprotocol/client";
import {
  coerceAndValidateFormValues,
  humanizeName,
  extractMultiSelectOptions,
  formatChoice,
  uniqueLabels,
  uniqueAction,
  type ElicitationValue,
  type FormProperty,
} from "./elicitation-form-values.ts";

export interface ElicitationDialogOptions {
  signal?: AbortSignal;
  timeout?: number;
}

export interface ElicitationCustomComponent {
  render: (width: number) => readonly string[];
  invalidate: () => void;
  dispose?: () => void;
}

export interface ElicitationUIContext {
  select: (
    title: string,
    options: string[],
    opts?: ElicitationDialogOptions,
  ) => Promise<string | undefined>;
  input: (
    title: string,
    placeholder?: string,
    opts?: ElicitationDialogOptions,
  ) => Promise<string | undefined>;
  notify: (message: string, type?: "info" | "warning" | "error") => void;
  editor?: (title: string, prefill?: string) => Promise<string | undefined>;
  custom?: <T>(
    factory: (
      tui: unknown,
      theme: unknown,
      keybindings: unknown,
      done: (result: T) => void,
    ) => ElicitationCustomComponent | Promise<ElicitationCustomComponent>,
    options?: object,
  ) => Promise<T>;
}
type FieldInput = { name: string; schema: FormProperty; current?: ElicitationValue };
type FieldResult = { cancelled: true } | { cancelled: false; value: ElicitationValue };

/**
 * Bind every dialog this UI opens to `signal`, so an elicitation handler settles when its
 * owning runtime stops instead of waiting for an answer that can no longer be delivered.
 */
export function bindDialogSignal(
  ui: ElicitationUIContext,
  signal: AbortSignal,
): ElicitationUIContext {
  const dialogOptions = (options?: ElicitationDialogOptions): ElicitationDialogOptions => {
    const own = options?.signal;
    return { ...options, signal: own === undefined ? signal : AbortSignal.any([own, signal]) };
  };
  const bound: ElicitationUIContext = {
    select: (title, choices, options) => ui.select(title, choices, dialogOptions(options)),
    input: (title, placeholder, options) => ui.input(title, placeholder, dialogOptions(options)),
    notify: (message, type) => ui.notify(message, type),
  };
  const editor = ui.editor?.bind(ui);
  if (editor !== undefined) {
    bound.editor = (title, prefill) => bindDialogEditor(editor, signal, title, prefill);
  }
  if (ui.custom !== undefined) {
    bound.custom = ui.custom.bind(ui);
  }
  return bound;
}

function bindDialogEditor(
  editor: NonNullable<ElicitationUIContext["editor"]>,
  signal: AbortSignal,
  title: string,
  prefill: string | undefined,
): Promise<string | undefined> {
  if (signal.aborted) {
    return Promise.resolve(undefined);
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => {
      onAbort = undefined;
      resolve(undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([editor(title, prefill), aborted]).finally(() => {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  });
}

export async function collectValidField(
  ui: ElicitationUIContext,
  params: ElicitRequestFormParams,
  field: FieldInput,
  signal?: AbortSignal,
): Promise<FieldResult> {
  const { name, schema } = field;
  let current = field.current;
  const required = params.requestedSchema.required?.includes(name) === true;
  const label = fieldDisplayName(name, schema);
  while (true) {
    const result = await collectField(ui, params, { name, schema, current }, signal);
    if (!("value" in result)) {
      return result;
    }
    try {
      coerceAndValidateFormValues(
        {
          ...params,
          requestedSchema: {
            type: "object",
            properties: { [label]: schema },
            ...(required ? { required: [label] } : {}),
          },
        },
        { [label]: result.value },
      );
      return result;
    } catch (error) {
      ui.notify(
        sanitizeTerminalText(error instanceof Error ? error.message : String(error)),
        "error",
      );
      current = result.value;
    }
  }
}

export function fieldDisplayName(name: string, schema: FormProperty): string {
  return sanitizeTerminalText(schema.title ?? humanizeName(name));
}

function stringConstraints(schema: Extract<FormProperty, { type: "string" }>): string[] {
  const parts: string[] = [];
  if ("minLength" in schema && schema.minLength !== undefined) {
    parts.push(`min ${schema.minLength} char${schema.minLength === 1 ? "" : "s"}`);
  }
  if ("maxLength" in schema && schema.maxLength !== undefined) {
    parts.push(`max ${schema.maxLength} char${schema.maxLength === 1 ? "" : "s"}`);
  }
  if ("format" in schema && schema.format !== undefined) {
    parts.push(`format: ${schema.format}`);
  }
  return parts;
}

function numberConstraints(
  schema: Extract<FormProperty, { type: "number" | "integer" }>,
): string[] {
  const parts: string[] = [];
  if (schema.type === "integer") {
    parts.push("integer");
  }
  if (schema.minimum !== undefined) {
    parts.push(`min ${schema.minimum}`);
  }
  if (schema.maximum !== undefined) {
    parts.push(`max ${schema.maximum}`);
  }
  return parts;
}

function arrayConstraints(schema: Extract<FormProperty, { type: "array" }>): string[] {
  const parts: string[] = [];
  if (schema.minItems !== undefined) {
    parts.push(`min ${schema.minItems} item${schema.minItems === 1 ? "" : "s"}`);
  }
  if (schema.maxItems !== undefined) {
    parts.push(`max ${schema.maxItems} item${schema.maxItems === 1 ? "" : "s"}`);
  }
  return parts;
}

function fieldConstraints(schema: FormProperty, required: boolean): string[] {
  const parts = required ? ["required"] : [];
  switch (schema.type) {
    case "string":
      parts.push(...stringConstraints(schema));
      break;
    case "number":
    case "integer":
      parts.push(...numberConstraints(schema));
      break;
    case "array":
      parts.push(...arrayConstraints(schema));
      break;
    case "boolean":
      break;
  }
  return parts;
}

export function fieldTitle(name: string, schema: FormProperty, required: boolean): string {
  const parts = fieldConstraints(schema, required);
  const constraints = parts.length > 0 ? `(${parts.join(", ")})` : "";
  return sanitizeTerminalText(
    [fieldDisplayName(name, schema), constraints, schema.description].filter(Boolean).join(" "),
  );
}

function choiceDisplayForValue(
  schema: Extract<FormProperty, { type: "string" } | { type: "array" }>,
  value: string,
): string {
  if (schema.type === "array") {
    const option = extractMultiSelectOptions(schema).find((entry) => entry.value === value);
    return option?.display ?? value;
  }
  if ("oneOf" in schema) {
    const option = schema.oneOf.find((entry) => entry.const === value);
    return option === undefined ? value : formatChoice(option.const, option.title);
  }
  if ("enum" in schema) {
    const index = schema.enum.indexOf(value);
    const title = "enumNames" in schema && index >= 0 ? schema.enumNames?.[index] : undefined;
    return formatChoice(value, title);
  }
  return value;
}

export function formatReviewValue(schema: FormProperty, value: ElicitationValue): string {
  if (value === undefined) {
    return "(omitted)";
  }
  switch (schema.type) {
    case "boolean":
      return value === true ? "Yes" : "No";
    case "array": {
      if (!Array.isArray(value) || value.length === 0) {
        return "(empty)";
      }
      return value.map((item) => choiceDisplayForValue(schema, item)).join(", ");
    }
    case "string": {
      const text = String(value);
      if (text === "") {
        return "(empty)";
      }
      return choiceDisplayForValue(schema, text);
    }
    case "number":
    case "integer":
      return String(value);
  }
}

async function selectFieldAction(
  ui: ElicitationUIContext,
  title: string,
  schema: FormProperty,
  required: boolean,
  labels: string[],
): Promise<FieldResult | { index: number }> {
  const actions = [...labels];
  const useDefault =
    schema.default === undefined
      ? undefined
      : uniqueAction(
          `Use default (${sanitizeTerminalText(formatReviewValue(schema, schema.default))})`,
          actions,
        );
  if (useDefault !== undefined) {
    actions.push(useDefault);
  }
  const omit = required ? undefined : uniqueAction("Omit", actions);
  if (omit !== undefined) {
    actions.push(omit);
  }
  const action = actions.length === 1 ? actions[0] : await ui.select(title, actions);
  if (action === undefined) {
    return { cancelled: true };
  }
  if (action === useDefault) {
    return { cancelled: false, value: schema.default };
  }
  if (action === omit) {
    return { cancelled: false, value: undefined };
  }
  const index = labels.indexOf(action);
  return index < 0 ? { cancelled: true } : { index };
}

async function collectEnum(
  ui: ElicitationUIContext,
  title: string,
  schema: Extract<FormProperty, { enum: string[] } | { oneOf: unknown }>,
  required: boolean,
  current: ElicitationValue | undefined,
): Promise<FieldResult> {
  const choices =
    "oneOf" in schema
      ? schema.oneOf.map((option) => ({
          value: option.const,
          display: formatChoice(option.const, option.title),
        }))
      : schema.enum.map((value, index) => ({
          value,
          display: formatChoice(
            value,
            "enumNames" in schema ? schema.enumNames?.[index] : undefined,
          ),
        }));
  const entries = choices.map((choice) => ({
    value: choice.value,
    label: choice.display,
  }));
  const currentIndex = entries.findIndex((entry) => entry.value === current);
  if (currentIndex >= 0) {
    const [chosen] = entries.splice(currentIndex, 1);
    if (chosen !== undefined) {
      chosen.label = `✓ ${chosen.label}`;
      entries.unshift(chosen);
    }
  }
  const labels = uniqueLabels(entries.map((entry) => entry.label));
  const action = await selectFieldAction(ui, title, schema, required, labels);
  if (!("index" in action)) {
    return action;
  }
  const picked = entries[action.index];
  if (picked === undefined) {
    return { cancelled: true };
  }
  return { cancelled: false, value: picked.value };
}

async function collectBoolean(
  ui: ElicitationUIContext,
  title: string,
  schema: Extract<FormProperty, { type: "boolean" }>,
  required: boolean,
  current: ElicitationValue | undefined,
): Promise<FieldResult> {
  const yes = { label: current === true ? "✓ Yes" : "Yes", value: true };
  const no = { label: current === false ? "✓ No" : "No", value: false };
  const primary = current === false ? [no, yes] : [yes, no];
  const action = await selectFieldAction(
    ui,
    title,
    schema,
    required,
    primary.map((entry) => entry.label),
  );
  if (!("index" in action)) {
    return action;
  }
  const picked = primary[action.index];
  if (picked === undefined) {
    return { cancelled: true };
  }
  return { cancelled: false, value: picked.value };
}

async function collectMulti(
  ui: ElicitationUIContext,
  title: string,
  schema: Extract<FormProperty, { type: "array" }>,
  current?: ElicitationValue,
): Promise<FieldResult> {
  const choices = extractMultiSelectOptions(schema);
  const selected = new Set(Array.isArray(current) ? current : []);
  while (true) {
    const displays = uniqueLabels(
      choices.map((choice) =>
        selected.has(choice.value) ? `✓ ${choice.display}` : choice.display,
      ),
    );
    const done = uniqueAction("Done", displays);
    const picked = await ui.select(title, [done, ...displays]);
    if (picked === undefined) {
      return { cancelled: true };
    }
    if (picked === done) {
      return { cancelled: false, value: [...selected] };
    }
    const choice = choices[displays.indexOf(picked)];
    if (!choice) {
      continue;
    }
    if (selected.has(choice.value)) {
      selected.delete(choice.value);
    } else {
      selected.add(choice.value);
    }
  }
}

async function collectText(
  ui: ElicitationUIContext,
  title: string,
  current?: ElicitationValue,
  signal?: AbortSignal,
): Promise<FieldResult> {
  const prefill = current === undefined ? undefined : String(current);
  if (prefill !== undefined) {
    const customResult = await promptPrefilledWithCustom(ui, title, prefill, signal);
    if (customResult.supported) {
      return customResult.value === undefined
        ? { cancelled: true }
        : { cancelled: false, value: customResult.value };
    }
    if (ui.editor !== undefined) {
      const entered = await ui.editor(title, prefill);
      return entered === undefined ? { cancelled: true } : { cancelled: false, value: entered };
    }
  }
  const entered = await ui.input(title, prefill);
  return entered === undefined ? { cancelled: true } : { cancelled: false, value: entered };
}

type PrefilledDialogResult = { supported: false } | { supported: true; value: string | undefined };
type ExtensionInputComponentClass = typeof ExtensionInputComponent;
type ExtensionInputTui = NonNullable<
  NonNullable<ConstructorParameters<ExtensionInputComponentClass>[4]>["tui"]
>;

function isExtensionInputTui(value: unknown): value is ExtensionInputTui {
  return (
    typeof value === "object" &&
    value !== null &&
    "requestRender" in value &&
    typeof value.requestRender === "function"
  );
}

async function loadExtensionInputComponent(): Promise<ExtensionInputComponentClass | undefined> {
  try {
    const host = await import("@earendil-works/pi-coding-agent");
    return typeof host.ExtensionInputComponent === "function"
      ? host.ExtensionInputComponent
      : undefined;
  } catch {
    return undefined;
  }
}

async function promptPrefilledWithCustom(
  ui: ElicitationUIContext,
  title: string,
  prefill: string,
  signal: AbortSignal | undefined,
): Promise<PrefilledDialogResult> {
  if (ui.custom === undefined) {
    return { supported: false };
  }
  const ExtensionInputComponent = await loadExtensionInputComponent();
  if (ExtensionInputComponent === undefined) {
    return { supported: false };
  }
  const opened = { value: false };
  const value = await ui.custom<string | undefined>((tui, _theme, _keybindings, done) => {
    opened.value = true;
    const current: { component?: InstanceType<ExtensionInputComponentClass> } = {};
    let settled = false;
    const finish = (result: string | undefined) => {
      if (settled) {
        return;
      }
      settled = true;
      if (signal !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
      current.component?.dispose();
      done(result);
    };
    const onAbort = () => finish(undefined);
    const component = new ExtensionInputComponent(
      title,
      undefined,
      (entered) => finish(entered),
      () => finish(undefined),
      { ...(isExtensionInputTui(tui) ? { tui } : {}), initialValue: prefill },
    );
    current.component = component;
    if (signal !== undefined) {
      if (signal.aborted) {
        finish(undefined);
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }
    return component;
  });
  if (!opened.value) {
    return { supported: false };
  }
  return { supported: true, value };
}

async function collectField(
  ui: ElicitationUIContext,
  params: ElicitRequestFormParams,
  field: FieldInput,
  signal?: AbortSignal,
): Promise<FieldResult> {
  const { name, schema, current } = field;
  const required = params.requestedSchema.required?.includes(name) === true;
  const title = fieldTitle(name, schema, required);
  if (schema.type === "string" && ("enum" in schema || "oneOf" in schema)) {
    return collectEnum(ui, title, schema, required, current);
  }
  if (schema.type === "boolean") {
    return collectBoolean(ui, title, schema, required, current);
  }
  const action = await selectFieldAction(ui, title, schema, required, [
    schema.type === "array" ? "Choose values" : "Enter value",
  ]);
  if (!("index" in action)) {
    return action;
  }
  return schema.type === "array"
    ? collectMulti(ui, title, schema, current)
    : collectText(ui, title, current, signal);
}
