import { sanitizeTerminalText } from "./utils.ts";
import { abortable } from "./abort.ts";
import type { ElicitRequestFormParams } from "@modelcontextprotocol/client";
import {
  promptDialogMultiSelect,
  promptDialogSelect,
  type DialogTui,
  type DialogUI,
} from "./dialog-prompt.ts";
import { stringEnum, stringOneOf } from "./elicitation-form-schema.ts";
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
  custom?: NonNullable<DialogUI["custom"]>;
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
    return {
      ...options,
      signal: own === undefined || own === signal ? signal : AbortSignal.any([own, signal]),
    };
  };
  const bound: ElicitationUIContext = {
    select: (title, choices, options) => ui.select(title, choices, dialogOptions(options)),
    input: (title, placeholder, options) => ui.input(title, placeholder, dialogOptions(options)),
    notify: (message, type) => ui.notify(message, type),
  };
  if (ui.custom !== undefined) {
    bound.custom = ui.custom.bind(ui);
  }
  return bound;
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
  const oneOf = stringOneOf(schema);
  if (oneOf !== undefined) {
    const option = oneOf.find((entry) => entry.const === value);
    return option === undefined ? value : formatChoice(option.const, option.title);
  }
  const enumValues = stringEnum(schema);
  if (enumValues !== undefined) {
    const index = enumValues.indexOf(value);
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
  signal?: AbortSignal,
  initialIndex?: number,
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
  const action =
    actions.length === 1
      ? actions[0]
      : await promptDialogSelect(ui, {
          title,
          actions,
          signal,
          initialIndex,
          blocked: { kind: "question", message: title },
        });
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
  schema: Extract<FormProperty, { type: "string" }>,
  required: boolean,
  current: ElicitationValue | undefined,
  signal?: AbortSignal,
): Promise<FieldResult> {
  const oneOf = stringOneOf(schema);
  const enumValues = stringEnum(schema);
  let choices: Array<{ value: string; display: string }>;
  if (oneOf !== undefined) {
    choices = oneOf.map((option) => ({
      value: option.const,
      display: formatChoice(option.const, option.title),
    }));
  } else if (enumValues !== undefined) {
    choices = enumValues.map((value, index) => ({
      value,
      display: formatChoice(value, "enumNames" in schema ? schema.enumNames?.[index] : undefined),
    }));
  } else {
    choices = [];
  }
  const entries = choices.map((choice) => ({
    value: choice.value,
    label: choice.display,
  }));
  const currentIndex = entries.findIndex((entry) => entry.value === current);
  const labels = uniqueLabels(
    entries.map((entry, index) => (index === currentIndex ? `✓ ${entry.label}` : entry.label)),
  );
  const action = await selectFieldAction(
    ui,
    title,
    schema,
    required,
    labels,
    signal,
    currentIndex >= 0 ? currentIndex : undefined,
  );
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
  signal?: AbortSignal,
): Promise<FieldResult> {
  const primary = [
    { label: current === true ? "✓ Yes" : "Yes", value: true },
    { label: current === false ? "✓ No" : "No", value: false },
  ];
  const action = await selectFieldAction(
    ui,
    title,
    schema,
    required,
    primary.map((entry) => entry.label),
    signal,
    current === false ? 1 : 0,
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
  signal?: AbortSignal,
): Promise<FieldResult> {
  const options = extractMultiSelectOptions(schema);
  const labels = uniqueLabels(options.map((choice) => choice.display));
  const result = await promptDialogMultiSelect(ui, {
    title,
    choices: options.map((choice, index) => ({
      value: choice.value,
      label: labels[index] ?? choice.display,
    })),
    initialSelected: Array.isArray(current) ? current : [],
    signal,
    blocked: { kind: "question", message: title },
  });
  return result === undefined ? { cancelled: true } : { cancelled: false, value: result };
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
    // The host editor has no cancellation signal, so only offer it when the handler is not cancellable.
    if (signal === undefined && ui.editor !== undefined) {
      const entered = await ui.editor(title, prefill);
      return entered === undefined ? { cancelled: true } : { cancelled: false, value: entered };
    }
  }
  const isAborted = (): boolean => signal?.aborted === true;
  if (isAborted()) {
    return { cancelled: true };
  }
  try {
    const inputPromise = signal ? ui.input(title, prefill, { signal }) : ui.input(title, prefill);
    const entered = await abortable(inputPromise, signal);
    return entered === undefined ? { cancelled: true } : { cancelled: false, value: entered };
  } catch (error) {
    if (isAborted()) {
      return { cancelled: true };
    }
    throw error;
  }
}

type PrefilledDialogResult = { supported: false } | { supported: true; value: string | undefined };
type ExtensionInputComponentInstance = {
  render: (width: number) => string[];
  handleInput: (data: string) => void;
  invalidate: () => void;
  dispose: () => void;
};
type ExtensionInputComponentClass = new (
  title: string,
  placeholder: string | undefined,
  onSubmit: (value: string) => void,
  onCancel: () => void,
  options?: { tui?: DialogTui; initialValue?: string },
) => ExtensionInputComponentInstance;

function isExtensionInputComponentClass(value: unknown): value is ExtensionInputComponentClass {
  return typeof value === "function";
}

async function loadExtensionInputComponent(): Promise<ExtensionInputComponentClass | undefined> {
  try {
    const host = await import("@earendil-works/pi-coding-agent");
    const candidate: unknown = host.ExtensionInputComponent;
    return isExtensionInputComponentClass(candidate) ? candidate : undefined;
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
  const isAborted = (): boolean => signal?.aborted === true;
  if (isAborted()) {
    return { supported: true, value: undefined };
  }
  const ExtensionInputComponent = await loadExtensionInputComponent();
  if (isAborted()) {
    return { supported: true, value: undefined };
  }
  if (ExtensionInputComponent === undefined) {
    return { supported: false };
  }
  const opened = { value: false };
  const value = await ui.custom<string | undefined>(
    (tui, _theme, _keybindings, done) => {
      opened.value = true;
      let settled = false;
      const original: { dispose?: () => void } = {};
      const finish = (result: string | undefined) => {
        if (settled) {
          return;
        }
        settled = true;
        if (signal !== undefined) {
          signal.removeEventListener("abort", onAbort);
        }
        original.dispose?.();
        done(result);
      };
      const onAbort = () => finish(undefined);
      const component = new ExtensionInputComponent(
        title,
        undefined,
        (entered) => finish(entered),
        () => finish(undefined),
        { tui, initialValue: prefill },
      );
      original.dispose = component.dispose.bind(component);
      component.dispose = () => finish(undefined);
      if (signal !== undefined) {
        if (signal.aborted) {
          queueMicrotask(onAbort);
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }
      return component;
    },
    { blocked: { kind: "question", message: title } },
  );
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
  if (
    schema.type === "string" &&
    (stringEnum(schema) !== undefined || stringOneOf(schema) !== undefined)
  ) {
    return collectEnum(ui, title, schema, required, current, signal);
  }
  if (schema.type === "boolean") {
    return collectBoolean(ui, title, schema, required, current, signal);
  }
  const action = await selectFieldAction(
    ui,
    title,
    schema,
    required,
    [schema.type === "array" ? "Choose values" : "Enter value"],
    signal,
  );
  if (!("index" in action)) {
    return action;
  }
  return schema.type === "array"
    ? collectMulti(ui, title, schema, current, signal)
    : collectText(ui, title, current, signal);
}
