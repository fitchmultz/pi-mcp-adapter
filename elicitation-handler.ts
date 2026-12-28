import {
  type Client,
  ProtocolErrorCode,
  ProtocolError,
  type ElicitRequest,
  type ElicitRequestFormParams,
  type ElicitRequestURLParams,
  type ElicitResult,
} from "@modelcontextprotocol/client";

import {
  compactHeaderLine,
  dialogFits,
  fitDialogLine,
  fitDialogPair,
  paginateDialogRows,
  pagerDialogActions,
  type PaginatedDialog,
} from "./dialog-pages.ts";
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

async function selectCompactPager(
  ui: ElicitationUIContext,
  text: string,
  label: string,
  options: { signal?: AbortSignal | undefined; context?: string | undefined } = {},
): Promise<"back" | "cancel"> {
  const contextSuffix =
    options.context !== undefined && options.context !== "" ? ` - ${options.context}` : "";
  const header = async (pageIndex: number, pageCount: number) => [
    await fitDialogLine(`${label} (Page ${pageIndex + 1} of ${pageCount})${contextSuffix}`),
  ];
  const paged = await paginateDialogRows(text, {
    headerLines: header,
    compactHeaderLines: header,
    actions: pagerDialogActions,
  });
  let pageIndex = 0;
  while (true) {
    const decision = await ui.select(paged.titles[pageIndex] ?? "", paged.actions[pageIndex] ?? []);
    if (decision === undefined) {
      return options.signal?.aborted === true ? "cancel" : "back";
    }
    if (decision === "Next page") {
      pageIndex = Math.min(paged.pageCount - 1, pageIndex + 1);
      continue;
    }
    if (decision === "Previous page") {
      pageIndex = Math.max(0, pageIndex - 1);
      continue;
    }
    if (decision === "Back") {
      return "back";
    }
  }
}

async function selectCompactFormConsent(
  options: ElicitationHandlerOptions,
  message: string,
): Promise<FormConsent> {
  const actions = ["Continue", "Review message", "Decline"];
  const conciseTitle = `MCP Input Request: ${sanitizeTerminalText(options.serverName)}`;
  const title = await fitDialogLine(conciseTitle);
  while (true) {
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
    if (decision === "Review message") {
      const serverLabel = `Server: ${sanitizeTerminalText(options.serverName)}`;
      const pager = await selectCompactPager(options.ui, `${serverLabel}\n${message}`, "Message", {
        signal: options.signal,
        context: serverLabel,
      });
      if (pager === "cancel") {
        return "cancel";
      }
    }
  }
}

async function selectFormConsent(
  options: ElicitationHandlerOptions,
  params: ElicitRequestFormParams,
): Promise<FormConsent> {
  const headerLines = [
    "MCP Input Request",
    `Server: ${sanitizeTerminalText(options.serverName)}`,
    "",
  ];
  const message = sanitizeTerminalDisplayText(params.message.replace(/\r\n?/g, "\n"));
  const shortTitle = [...headerLines, message].join("\n");
  const shortActions = ["Continue", "Decline"];
  if (await dialogFits(shortTitle, shortActions)) {
    const decision = await options.ui.select(shortTitle, shortActions);
    if (decision === undefined || options.signal?.aborted === true) {
      return "cancel";
    }
    return decision === "Decline" ? "decline" : "continue";
  }
  const paged = await paginateDialogRows(params.message, {
    headerLines: () => headerLines,
    suffixLines: (pageIndex, pageCount) => ["", `(Page ${pageIndex + 1} of ${pageCount})`],
    compactHeaderLines: async (pageIndex, pageCount) => [
      await fitDialogLine(
        `${compactHeaderLine(headerLines)} (Page ${pageIndex + 1} of ${pageCount})`,
      ),
    ],
    actions: (pageIndex, pageCount) => [
      "Continue",
      ...(pageIndex > 0 ? ["Previous page"] : []),
      ...(pageIndex < pageCount - 1 ? ["Next page"] : []),
      "Decline",
    ],
  });
  if (!paged.fits) {
    return selectCompactFormConsent(options, message);
  }
  return await selectPagedFormConsent(options, paged);
}

async function selectPagedFormConsent(
  options: ElicitationHandlerOptions,
  paged: PaginatedDialog,
): Promise<FormConsent> {
  let pageIndex = 0;
  while (true) {
    const decision = await options.ui.select(
      paged.titles[pageIndex] ?? "",
      paged.actions[pageIndex] ?? [],
    );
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
      pageIndex = Math.min(paged.pageCount - 1, pageIndex + 1);
    } else if (decision === "Previous page") {
      pageIndex = Math.max(0, pageIndex - 1);
    }
  }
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
      values[edit.name] = edit.value;
    }
  }
}

async function selectReviewAction(
  options: ElicitationHandlerOptions,
  properties: Array<[string, FormProperty]>,
  content: Record<string, string | number | boolean | string[]>,
): Promise<string | undefined> {
  const rows = reviewRows(properties, content);
  const headerLines = [`Review input for ${sanitizeTerminalText(options.serverName)}`, ""];
  const shortActions =
    properties.length > 0 ? ["Submit", "Edit", "Decline"] : ["Submit", "Decline"];
  const shortTitle = [...headerLines, ...rows].join("\n");
  if (await dialogFits(shortTitle, shortActions)) {
    return options.ui.select(shortTitle, shortActions);
  }
  const paged = await paginateReview(rows, headerLines, properties.length > 0);
  if (!paged.fits) {
    return selectCompactReview(options, rows, headerLines, properties.length > 0);
  }
  let pageIndex = 0;
  while (true) {
    const action = await options.ui.select(
      paged.titles[pageIndex] ?? "",
      paged.actions[pageIndex] ?? [],
    );
    if (action === "Next page") {
      pageIndex = Math.min(paged.pageCount - 1, pageIndex + 1);
      continue;
    }
    if (action === "Previous page") {
      pageIndex = Math.max(0, pageIndex - 1);
      continue;
    }
    return action;
  }
}

async function selectCompactReview(
  options: ElicitationHandlerOptions,
  rows: string[],
  headerLines: string[],
  hasEditableFields: boolean,
): Promise<string | undefined> {
  const actions = ["Submit", ...(hasEditableFields ? ["Edit"] : []), "Review fields", "Decline"];
  const header = compactHeaderLine(headerLines);
  const title = await fitDialogLine(header);
  while (true) {
    const action = await options.ui.select(title, actions);
    if (action === undefined) {
      return undefined;
    }
    if (action === "Review fields") {
      const serverLabel = `Server: ${sanitizeTerminalText(options.serverName)}`;
      const pager = await selectCompactPager(
        options.ui,
        [serverLabel, ...rows].join("\n"),
        "Review fields",
        {
          signal: options.signal,
          context: serverLabel,
        },
      );
      if (pager === "cancel") {
        return undefined;
      }
      continue;
    }
    return action;
  }
}

async function paginateReview(
  rows: string[],
  headerLines: string[],
  hasEditableFields: boolean,
): Promise<PaginatedDialog> {
  return paginateDialogRows(rows.join("\n"), {
    headerLines: () => headerLines,
    suffixLines: (pageIndex, pageCount) => ["", `(Page ${pageIndex + 1} of ${pageCount})`],
    compactHeaderLines: async (pageIndex, pageCount) => [
      await fitDialogLine(
        `${compactHeaderLine(headerLines)} (Page ${pageIndex + 1} of ${pageCount})`,
      ),
    ],
    actions: (pageIndex, pageCount) => [
      "Submit",
      ...(hasEditableFields ? ["Edit"] : []),
      ...(pageIndex > 0 ? ["Previous page"] : []),
      ...(pageIndex < pageCount - 1 ? ["Next page"] : []),
      "Decline",
    ],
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

function reviewRows(
  properties: Array<[string, FormProperty]>,
  content: Record<string, string | number | boolean | string[]>,
): string[] {
  return properties.map(([name, schema]) => {
    return `${fieldDisplayName(name, schema)}: ${sanitizeTerminalDisplayText(formatReviewValue(schema, content[name]))}`;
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

function urlDialogHeaderLines(options: ElicitationHandlerOptions, parsed: URL): string[] {
  return [
    "MCP Browser Request",
    `Server: ${sanitizeTerminalText(options.serverName)}`,
    `Host: ${parsed.host}`,
    "",
  ];
}

function urlShortTitle(
  options: ElicitationHandlerOptions,
  parsed: URL,
  params: ElicitRequestURLParams,
): string {
  return [
    "MCP Browser Request",
    `Server: ${sanitizeTerminalText(options.serverName)}`,
    "",
    sanitizeTerminalDisplayText(params.message),
    "",
    `Host: ${parsed.host}`,
    `Full URL: ${sanitizeTerminalText(params.url)}`,
    "",
    "Open this URL in your browser?",
  ].join("\n");
}

async function paginateUrlDialog(
  options: ElicitationHandlerOptions,
  parsed: URL,
  failure: string | undefined,
  body: string,
): Promise<PaginatedDialog> {
  const headerLines = urlDialogHeaderLines(options, parsed);
  return paginateDialogRows(body, {
    headerLines: () => headerLines,
    suffixLines: (pageIndex, pageCount) => ["", `(Page ${pageIndex + 1} of ${pageCount})`],
    compactHeaderLines: async (pageIndex, pageCount) => [
      await fitDialogLine(
        `${compactHeaderLine(headerLines)} (Page ${pageIndex + 1} of ${pageCount})`,
      ),
    ],
    actions: (pageIndex, pageCount) => urlDialogActions(failure, pageIndex, pageCount),
  });
}

function urlDialogBody(params: ElicitRequestURLParams, failure: string | undefined): string {
  return failure === undefined
    ? `${params.message}\n\nFull URL: ${params.url}`
    : `Full URL: ${params.url}\nCould not open browser:\n${failure}\n\n${params.message}`;
}

async function runCompactUrlDialog(
  options: ElicitationHandlerOptions,
  ui: ElicitationUIContext,
  parsed: URL,
  params: ElicitRequestURLParams,
  initialFailure: string | undefined,
): Promise<UrlLoopOutcome> {
  const serverLabel = `Server: ${sanitizeTerminalText(options.serverName)}`;
  const hostLabel = `Host: ${parsed.host}`;
  const identity = await fitDialogPair(serverLabel, " - ", hostLabel);
  const serverContext = `${serverLabel} - ${hostLabel}`;
  const failureNotice = await fitDialogLine("Could not open browser");
  let failure = initialFailure;
  while (true) {
    const actions = [
      failure === undefined ? "Open" : "Retry",
      "Show full details",
      failure === undefined ? "Decline" : "Cancel",
    ];
    const title = failure === undefined ? identity : `${identity}\n${failureNotice}`;
    const decision = await ui.select(title, actions);
    if (decision === undefined || options.signal?.aborted === true) {
      return { done: { action: "cancel" } };
    }
    if (decision === "Show full details") {
      const detailLines = [
        `Server: ${sanitizeTerminalText(options.serverName)}`,
        `Host: ${parsed.host}`,
        `Full URL: ${sanitizeTerminalText(params.url)}`,
      ];
      if (failure !== undefined) {
        detailLines.push("Could not open browser:", failure);
      }
      detailLines.push("", sanitizeTerminalDisplayText(params.message));
      const pager = await selectCompactPager(ui, detailLines.join("\n"), "Full details", {
        signal: options.signal,
        context: serverContext,
      });
      if (pager === "cancel") {
        return { done: { action: "cancel" } };
      }
      continue;
    }
    const outcome = await advanceUrlDialog(options, params, decision, 1, 0, failure);
    if ("done" in outcome) {
      return outcome;
    }
    failure = outcome.failure;
  }
}

async function finishCompactUrlDialog(
  options: ElicitationHandlerOptions,
  ui: ElicitationUIContext,
  parsed: URL,
  params: ElicitRequestURLParams,
  failure: string | undefined,
): Promise<ElicitResult> {
  const outcome = await runCompactUrlDialog(options, ui, parsed, params, failure);
  return "done" in outcome ? outcome.done : { action: "cancel" };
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
  pageCount: number,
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
    return { pageIndex: Math.min(pageCount - 1, pageIndex + 1), failure };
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
    const body = failure === undefined ? fullBody : urlDialogBody(params, failure);
    let title: string;
    let actions: string[];
    let pageCount = 1;
    const shortTitle = failure === undefined ? urlShortTitle(options, parsed, params) : undefined;
    if (shortTitle !== undefined && (await dialogFits(shortTitle, ["Open", "Decline"]))) {
      title = shortTitle;
      actions = ["Open", "Decline"];
    } else {
      const paged = await paginateUrlDialog(options, parsed, failure, body);
      if (!paged.fits) {
        return await finishCompactUrlDialog(options, ui, parsed, params, failure);
      }
      pageIndex = Math.min(pageIndex, paged.pageCount - 1);
      title = paged.titles[pageIndex] ?? "";
      actions = paged.actions[pageIndex] ?? [];
      pageCount = paged.pageCount;
    }
    const decision = await ui.select(title, actions);
    if (decision === undefined || options.signal?.aborted === true) {
      return { action: "cancel" };
    }
    const outcome = await advanceUrlDialog(
      options,
      params,
      decision,
      pageCount,
      pageIndex,
      failure,
    );
    if ("done" in outcome) {
      return outcome.done;
    }
    pageIndex = outcome.pageIndex;
    failure = outcome.failure;
  }
}
