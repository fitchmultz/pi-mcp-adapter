import {
  type Client,
  ProtocolErrorCode,
  ProtocolError,
  type ElicitRequest,
  type ElicitRequestFormParams,
  type ElicitRequestURLParams,
  type ElicitResult,
} from "@modelcontextprotocol/client";

import { dialogPages } from "./dialog-pages.ts";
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

async function pagedFormConsent(
  options: ElicitationHandlerOptions,
  pages: string[],
): Promise<FormConsent> {
  let pageIndex = 0;
  while (true) {
    const actions = ["Continue"];
    if (pageIndex > 0) {
      actions.push("Previous page");
    }
    if (pageIndex < pages.length - 1) {
      actions.push("Next page");
    }
    actions.push("Decline");
    const title = [
      "MCP Input Request",
      `Server: ${sanitizeTerminalText(options.serverName)}`,
      "",
      pages[pageIndex] ?? "",
      "",
      `(Page ${pageIndex + 1} of ${pages.length})`,
    ].join("\n");
    const decision = await options.ui.select(title, actions);
    if (decision === undefined || options.signal?.aborted === true) {
      return "cancel";
    }
    if (decision === "Decline") {
      return "decline";
    }
    if (decision === "Continue") {
      return "continue";
    }
    if (decision === "Next page") {
      pageIndex = Math.min(pages.length - 1, pageIndex + 1);
    } else if (decision === "Previous page") {
      pageIndex = Math.max(0, pageIndex - 1);
    }
  }
}

async function selectFormConsent(
  options: ElicitationHandlerOptions,
  params: ElicitRequestFormParams,
): Promise<FormConsent> {
  const { pages } = await dialogPages(params.message);
  if (pages.length === 1) {
    const decision = await options.ui.select(
      `MCP Input Request\nServer: ${sanitizeTerminalText(options.serverName)}\n\n${pages[0] ?? ""}`,
      ["Continue", "Decline"],
    );
    if (decision === undefined || options.signal?.aborted === true) {
      return "cancel";
    }
    return decision === "Decline" ? "decline" : "continue";
  }
  return pagedFormConsent(options, pages);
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
    values[name] = value.value;
  }

  while (true) {
    const content = coerceAndValidateFormValues(params, values);
    const action = await options.ui.select(
      formatReview(options.serverName, properties, content),
      properties.length > 0 ? ["Submit", "Edit", "Decline"] : ["Submit", "Decline"],
    );
    const result = reviewResult(action, content);
    if (result) {
      return result;
    }

    const edit = await editFormField(options.ui, params, { properties, values }, options.signal);
    if (edit.kind === "cancel") {
      return { action: "cancel" };
    }
    if (edit.kind === "edit") {
      values[edit.name] = edit.value;
    }
  }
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
  const selected = await ui.select("Choose a field to edit", labels);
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
    { name, schema, current: values[name] },
    signal,
  );
  if (!("value" in value)) {
    return { kind: "cancel" };
  }
  return { kind: "edit", name, value: value.value };
}

function formatReview(
  serverName: string,
  properties: Array<[string, FormProperty]>,
  content: Record<string, string | number | boolean | string[]>,
): string {
  const rows = properties.map(([name, schema]) => {
    return `${fieldDisplayName(name, schema)}: ${sanitizeTerminalDisplayText(formatReviewValue(schema, content[name]))}`;
  });
  return [`Review input for ${sanitizeTerminalText(serverName)}`, "", ...rows].join("\n");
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

function urlDialogActions(
  failure: string | undefined,
  pageIndex: number,
  pageCount: number,
): string[] {
  const actions = [failure === undefined ? "Open" : "Retry"];
  if (pageIndex > 0) {
    actions.push("Previous page");
  }
  if (pageIndex < pageCount - 1) {
    actions.push("Next page");
  }
  actions.push(failure === undefined ? "Decline" : "Cancel");
  return actions;
}

async function selectUrlAction(
  ui: ElicitationUIContext,
  options: ElicitationHandlerOptions,
  parsed: URL,
  params: ElicitRequestURLParams,
  failure: string | undefined,
  pages: { pages: string[]; wrapped: boolean },
  pageIndex: number,
): Promise<string | undefined> {
  if (failure === undefined && pages.pages.length === 1 && !pages.wrapped) {
    return ui.select(
      [
        "MCP Browser Request",
        `Server: ${sanitizeTerminalText(options.serverName)}`,
        "",
        sanitizeTerminalDisplayText(params.message),
        "",
        `Host: ${parsed.host}`,
        `Full URL: ${sanitizeTerminalText(params.url)}`,
        "",
        "Open this URL in your browser?",
      ].join("\n"),
      ["Open", "Decline"],
    );
  }
  const title = [
    "MCP Browser Request",
    `Server: ${sanitizeTerminalText(options.serverName)}`,
    `Host: ${parsed.host}`,
    "",
    pages.pages[pageIndex] ?? "",
    "",
    `(Page ${pageIndex + 1} of ${pages.pages.length})`,
  ].join("\n");
  return ui.select(title, urlDialogActions(failure, pageIndex, pages.pages.length));
}

type UrlAction = "open" | "decline" | "cancel" | "next" | "previous" | "ignore";

function urlDecisionAction(decision: string): UrlAction {
  switch (decision) {
    case "Open":
    case "Retry":
      return "open";
    case "Decline":
      return "decline";
    case "Cancel":
      return "cancel";
    case "Next page":
      return "next";
    case "Previous page":
      return "previous";
    default:
      return "ignore";
  }
}

type UrlLoopOutcome = { done: ElicitResult } | { pageIndex: number; failure: string | undefined };

async function advanceUrlDialog(
  options: ElicitationHandlerOptions,
  params: ElicitRequestURLParams,
  decision: string,
  pages: { pages: string[]; wrapped: boolean },
  pageIndex: number,
  failure: string | undefined,
): Promise<UrlLoopOutcome> {
  const action = urlDecisionAction(decision);
  if (action === "decline") {
    return { done: { action: "decline" } };
  }
  if (action === "cancel") {
    return { done: { action: "cancel" } };
  }
  if (action === "next") {
    return { pageIndex: Math.min(pages.pages.length - 1, pageIndex + 1), failure };
  }
  if (action === "previous") {
    return { pageIndex: Math.max(0, pageIndex - 1), failure };
  }
  if (action !== "open") {
    return { pageIndex, failure };
  }
  const launch = await openElicitationBrowser(options, params.url);
  if (launch.ok) {
    if (options.signal?.aborted === true) {
      return { done: { action: "cancel" } };
    }
    options.onUrlAccepted?.(params.elicitationId);
    options.ui.notify("Opened browser for MCP elicitation.", "info");
    return { done: { action: "accept" } };
  }
  if (options.signal?.aborted === true) {
    return { done: { action: "cancel" } };
  }
  return { pageIndex: 0, failure: launch.message };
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
  const fullBody = `${params.message}\n\nFull URL: ${params.url}`;
  let pageIndex = 0;
  let failure: string | undefined;

  while (true) {
    const body =
      failure === undefined
        ? fullBody
        : `Full URL: ${params.url}\nCould not open browser:\n${failure}\n\n${params.message}`;
    const pages = await dialogPages(body);
    const decision = await selectUrlAction(ui, options, parsed, params, failure, pages, pageIndex);
    if (decision === undefined || options.signal?.aborted === true) {
      return { action: "cancel" };
    }
    const outcome = await advanceUrlDialog(options, params, decision, pages, pageIndex, failure);
    if ("done" in outcome) {
      return outcome.done;
    }
    pageIndex = outcome.pageIndex;
    failure = outcome.failure;
  }
}
