import {
  type Client,
  ProtocolErrorCode,
  ProtocolError,
  type ElicitRequest,
  type ElicitRequestFormParams,
  type ElicitRequestURLParams,
  type ElicitResult,
} from "@modelcontextprotocol/client";
import { sanitizeTerminalText, sanitizeTerminalDisplayText } from "./utils.ts";
import { abortable } from "./abort.ts";
import {
  coerceAndValidateFormValues,
  uniqueLabels,
  type ElicitationValue,
  type FormProperty,
} from "./elicitation-form-values.ts";
import {
  bindDialogSignal,
  collectValidField,
  fieldDisplayName,
  formatReviewValue,
  type ElicitationUIContext,
} from "./elicitation-form-dialog.ts";
import { promptDialogSelect } from "./dialog-prompt.ts";
export { coerceAndValidateFormValues, type ElicitationValue } from "./elicitation-form-values.ts";
export type { ElicitationUIContext } from "./elicitation-form-dialog.ts";

export interface ElicitationHandlerOptions {
  serverName: string;
  ui: ElicitationUIContext;
  allowUrl: boolean;
  /** Opens authorization or confirmation URLs using the host browser opener when provided. */
  openBrowser?: (url: string) => Promise<void>;
  /** Dismisses every dialog this handler opens when the owning runtime stops. */
  signal?: AbortSignal;
  onUrlAccepted?: (elicitationId: string) => void;
}

export type ServerElicitationConfig = Omit<
  ElicitationHandlerOptions,
  "serverName" | "onUrlAccepted"
>;

export function registerElicitationHandler(
  client: Client,
  options: ElicitationHandlerOptions,
  own: (run: () => Promise<ElicitResult>) => Promise<ElicitResult> = (run) => run(),
): void {
  client.setRequestHandler("elicitation/create", (request, ctx) =>
    own(() =>
      handleElicitationRequest(
        {
          ...options,
          signal: options.signal
            ? AbortSignal.any([options.signal, ctx.mcpReq.signal])
            : ctx.mcpReq.signal,
        },
        request,
      ),
    ),
  );
}

export async function handleElicitationRequest(
  options: ElicitationHandlerOptions,
  request: ElicitRequest,
): Promise<ElicitResult> {
  options.signal?.throwIfAborted();
  if (request.params.mode === "url") {
    return handleUrlElicitation(options, request.params);
  }
  const ui = options.signal ? bindDialogSignal(options.ui, options.signal) : options.ui;
  return handleFormElicitation({ ...options, ui }, request.params);
}

type FormConsent = "continue" | "decline" | "cancel";

async function selectFormConsent(
  options: ElicitationHandlerOptions,
  params: ElicitRequestFormParams,
): Promise<FormConsent> {
  const message = sanitizeTerminalDisplayText(params.message.replace(/\r\n?/g, "\n"));
  const title = `MCP Input Request\nServer: ${sanitizeTerminalText(options.serverName)}`;
  const decision = await promptDialogSelect(options.ui, {
    title,
    body: message,
    actions: ["Continue", "Decline"],
    signal: options.signal,
    blocked: { kind: "question", message: title },
  });
  if (decision === undefined || options.signal?.aborted === true) {
    return "cancel";
  }
  return decision === "Decline" ? "decline" : "continue";
}

function defineOwnProperty<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export async function handleFormElicitation(
  options: ElicitationHandlerOptions,
  params: ElicitRequestFormParams,
): Promise<ElicitResult> {
  const consent = await selectFormConsent(options, params);
  if (consent === "cancel") {
    return { action: "cancel" };
  }
  if (consent === "decline") {
    return { action: "decline" };
  }

  const values: Record<string, ElicitationValue> = {};
  const properties = Object.entries(params.requestedSchema.properties);
  for (const [name, schema] of properties) {
    const value = await collectValidField(options.ui, params, { name, schema }, options.signal);
    if (!("value" in value)) {
      return { action: "cancel" };
    }
    defineOwnProperty(values, name, value.value);
  }

  while (true) {
    const content = coerceAndValidateFormValues(params, values);
    const action = await selectReviewAction(options, properties, content);
    const result = reviewResult(action, content);
    if (result) {
      return result;
    }
    const edit = await editFormField(options.ui, params, { properties, values }, options.signal);
    if (edit.kind === "cancel") {
      return { action: "cancel" };
    }
    if (edit.kind === "edit") {
      defineOwnProperty(values, edit.name, edit.value);
    }
  }
}

async function selectReviewAction(
  options: ElicitationHandlerOptions,
  properties: Array<[string, FormProperty]>,
  content: Record<string, string | number | boolean | string[]>,
): Promise<string | undefined> {
  const rows = reviewRows(properties, content);
  const title = `Review input for ${sanitizeTerminalText(options.serverName)}`;
  return await promptDialogSelect(options.ui, {
    title,
    body: rows.join("\n"),
    actions: properties.length > 0 ? ["Submit", "Edit", "Decline"] : ["Submit", "Decline"],
    signal: options.signal,
    blocked: { kind: "question", message: title },
  });
}

function reviewResult(
  action: string | undefined,
  content: Record<string, string | number | boolean | string[]>,
): ElicitResult | undefined {
  if (action === undefined) {
    return { action: "cancel" };
  }
  if (action === "Decline") {
    return { action: "decline" };
  }
  return action === "Submit" ? { action: "accept", content } : undefined;
}

async function editFormField(
  ui: ElicitationUIContext,
  params: ElicitRequestFormParams,
  form: { properties: Array<[string, FormProperty]>; values: Record<string, ElicitationValue> },
  signal?: AbortSignal,
): Promise<
  | { kind: "cancel" }
  | { kind: "unchanged" }
  | { kind: "edit"; name: string; value: ElicitationValue }
> {
  const { properties, values } = form;
  const labels = uniqueLabels(
    properties.map(
      ([name, schema]) => `${fieldDisplayName(name, schema)} (${sanitizeTerminalText(name)})`,
    ),
  );
  const title = "Choose a field to edit";
  const selected = await promptDialogSelect(ui, {
    title,
    actions: labels,
    signal,
    blocked: { kind: "question", message: title },
  });
  if (selected === undefined) {
    return { kind: "cancel" };
  }
  const property = properties[labels.indexOf(selected)];
  if (!property) {
    return { kind: "unchanged" };
  }
  const [name, schema] = property;
  const value = await collectValidField(
    ui,
    params,
    { name, schema, current: Object.hasOwn(values, name) ? values[name] : undefined },
    signal,
  );
  if (!("value" in value)) {
    return { kind: "cancel" };
  }
  return { kind: "edit", name, value: value.value };
}

function reviewRows(
  properties: Array<[string, FormProperty]>,
  content: Record<string, string | number | boolean | string[]>,
): string[] {
  return properties.map(([name, schema]) => {
    const value = Object.hasOwn(content, name) ? content[name] : undefined;
    return `${fieldDisplayName(name, schema)}: ${sanitizeTerminalDisplayText(formatReviewValue(schema, value))}`;
  });
}

type BrowserOpenResult = { ok: true } | { ok: false; message: string };

async function openElicitationBrowser(
  options: ElicitationHandlerOptions,
  url: string,
): Promise<BrowserOpenResult> {
  try {
    if (options.openBrowser) {
      await abortable(Promise.resolve(options.openBrowser(url)), options.signal);
    } else {
      const { default: open } = await import("open");
      options.signal?.throwIfAborted();
      await abortable(open(url), options.signal);
    }
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.signal?.aborted !== true) {
      const firstLine = message.split(/\r?\n/)[0] ?? message;
      options.ui.notify(
        `Could not open MCP elicitation URL: ${sanitizeTerminalText(firstLine)}`,
        "error",
      );
    }
    return { ok: false, message };
  }
}

function parseUrlElicitationTarget(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "URL elicitation supplied an invalid URL",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "URL elicitation only supports HTTP and HTTPS URLs",
    );
  }
  return parsed;
}

function urlDialogTitle(options: ElicitationHandlerOptions): string {
  return `MCP Browser Request\nServer: ${sanitizeTerminalText(options.serverName)}`;
}

function urlDialogBody(
  parsed: URL,
  params: ElicitRequestURLParams,
  failure: string | undefined,
): string {
  const message = sanitizeTerminalDisplayText(params.message.replace(/\r\n?/g, "\n"));
  const lines = [
    ...(failure === undefined ? [] : [`Could not open browser:\n${failure}`, ""]),
    message,
    "",
    `Host: ${parsed.host}`,
    `Full URL: ${sanitizeTerminalText(parsed.href)}`,
    "",
    failure === undefined
      ? "Open this URL in your browser?"
      : "Retry opening this URL in your browser?",
  ];
  return lines.join("\n");
}

export async function handleUrlElicitation(
  options: ElicitationHandlerOptions,
  params: ElicitRequestURLParams,
): Promise<ElicitResult> {
  if (!options.allowUrl) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "URL elicitation is not supported");
  }
  const parsed = parseUrlElicitationTarget(params.url);
  const ui = options.signal ? bindDialogSignal(options.ui, options.signal) : options.ui;
  const aborted = (): boolean => options.signal?.aborted === true;
  let failure: string | undefined;

  while (true) {
    const failed = failure !== undefined;
    const title = urlDialogTitle(options);
    const decision = await promptDialogSelect(ui, {
      title,
      body: urlDialogBody(parsed, params, failure),
      actions: failed ? ["Retry", "Cancel"] : ["Open", "Decline"],
      signal: options.signal,
      blocked: { kind: "auth", message: title },
    });
    if (decision === undefined || aborted()) {
      return { action: "cancel" };
    }
    if (decision === "Decline") {
      return { action: "decline" };
    }
    if (decision === "Cancel") {
      return { action: "cancel" };
    }
    if (decision !== "Open" && decision !== "Retry") {
      continue;
    }
    const launch = await openElicitationBrowser(options, parsed.href);
    if (launch.ok) {
      if (aborted()) {
        return { action: "cancel" };
      }
      options.onUrlAccepted?.(params.elicitationId);
      options.ui.notify("Opened browser for MCP elicitation.", "info");
      return { action: "accept" };
    }
    if (aborted()) {
      return { action: "cancel" };
    }
    failure = launch.message;
  }
}
