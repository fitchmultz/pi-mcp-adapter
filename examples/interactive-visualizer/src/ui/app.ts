import { App, PostMessageTransport } from "@modelcontextprotocol/ext-apps";
import Chart, { type ChartType } from "chart.js/auto";
import {
  getUiStreamHostContext,
  UI_STREAM_HOST_CONTEXT_KEY,
  UI_STREAM_RESULT_PATCH_METHOD,
  UI_STREAM_STRUCTURED_CONTENT_KEY,
  uiStreamResultPatchNotificationSchema,
} from "../../../../ui-stream-types.ts";
import { extractContent, parseChartInput, type ChartSpec } from "./chart-content.ts";

const app = new App({ name: "interactive-visualizer", version: "0.1.0" });
const root = getAppRoot();

const content = document.createElement("div");
content.className = "content";
root.appendChild(content);

const form = document.createElement("form");
form.className = "message-form";
const messageInput = document.createElement("input");
messageInput.type = "text";
messageInput.placeholder = "Send a message to the agent...";
messageInput.setAttribute("aria-label", "Message to agent");
const sendButton = document.createElement("button");
sendButton.type = "submit";
sendButton.textContent = "Send";
form.append(messageInput, sendButton);
root.appendChild(form);

const status = document.createElement("div");
status.className = "status";
status.setAttribute("role", "status");
status.setAttribute("aria-live", "polite");
root.appendChild(status);

const retryList = document.createElement("div");
retryList.className = "retry-list";
retryList.hidden = true;
root.appendChild(retryList);

interface FailedMessage {
  row: HTMLElement;
  retryButton: HTMLButtonElement;
}

let chartInstance: Chart<ChartType, unknown> | null = null;
let submissionPending = false;
let sendStatus = "";
let cancelStatus: string | undefined;
let statusSource: "send" | "cancel" | undefined;
let statusTimer: ReturnType<typeof setTimeout> | undefined;
let settledError = false;
let resultSettled = false;
let activeStreamId: string | undefined;
const settledStreamIds = new Set<string>();
const failedMessages: FailedMessage[] = [];

function getAppRoot(): HTMLElement {
  const element = document.getElementById("app");
  if (element === null) {
    throw new Error("The interactive visualizer requires an #app element");
  }
  return element;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nonEmptyText(value: string | undefined, fallback: string): string {
  return value === undefined || value.length === 0 ? fallback : value;
}

function destroyChart(): void {
  chartInstance?.destroy();
  chartInstance = null;
}

function cleanup(): void {
  if (statusTimer !== undefined) {
    clearTimeout(statusTimer);
    statusTimer = undefined;
  }
  destroyChart();
}

function renderStatus(): void {
  if (statusSource === "cancel") {
    status.textContent = cancelStatus ?? "";
  } else if (statusSource === "send") {
    status.textContent = sendStatus;
  } else {
    status.textContent = "";
  }
}

function setSendStatus(message: string, clearAfterMs?: number): void {
  if (statusTimer !== undefined) {
    clearTimeout(statusTimer);
    statusTimer = undefined;
  }
  sendStatus = message;
  statusSource = "send";
  renderStatus();
  if (clearAfterMs !== undefined) {
    statusTimer = setTimeout(() => {
      statusTimer = undefined;
      sendStatus = "";
      if (statusSource === "send") {
        statusSource = cancelStatus === undefined ? undefined : "cancel";
        renderStatus();
      }
    }, clearAfterMs);
  }
}

function setCancelStatus(message: string): void {
  cancelStatus = message;
  statusSource = "cancel";
  renderStatus();
}

function clearCancelStatus(): void {
  if (cancelStatus === undefined) {
    return;
  }
  cancelStatus = undefined;
  if (statusSource === "cancel") {
    statusSource = sendStatus === "" ? undefined : "send";
    renderStatus();
  }
}

function renderError(message: string): void {
  destroyChart();
  content.replaceChildren();
  const heading = document.createElement("h2");
  heading.textContent = "Visualization error";
  const detail = document.createElement("p");
  detail.className = "error";
  detail.textContent = message;
  content.append(heading, detail);
}

function renderChart(spec: ChartSpec): void {
  destroyChart();
  content.replaceChildren();

  const header = document.createElement("h2");
  header.textContent = nonEmptyText(spec.title, "Chart");
  const wrapper = document.createElement("div");
  wrapper.className = "chart-container";
  const canvas = document.createElement("canvas");
  wrapper.appendChild(canvas);
  content.append(header, wrapper);

  chartInstance = new Chart<ChartType, unknown>(canvas, {
    type: spec.type,
    data: {
      labels: spec.labels,
      datasets: spec.datasets.map((dataset) => {
        const color = dataset.color === null || dataset.color === "" ? undefined : dataset.color;
        return {
          ...dataset,
          label: dataset.label,
          data: dataset.data,
          ...(color === undefined ? {} : { backgroundColor: color, borderColor: color }),
        };
      }),
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 400 },
    },
  });
}

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NS = "http://www.w3.org/2000/xmlns/";
const FORBIDDEN_SVG_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "style",
  "set",
  "meta",
  "link",
  "base",
  "img",
  "audio",
  "video",
  "form",
  "input",
  "textarea",
  "button",
]);

function isForbiddenSvgElement(element: Element): boolean {
  const name = element.localName.toLowerCase();
  return FORBIDDEN_SVG_ELEMENTS.has(name) || name.startsWith("animate");
}

function hasDisallowedUrlReference(value: string): boolean {
  const openings = value.match(/url\s*\(/giu);
  if (openings === null) {
    return false;
  }
  const matches = [...value.matchAll(/url\s*\(([^)]*)\)/giu)];
  if (matches.length !== openings.length) {
    return true;
  }
  return matches.some((match) => {
    const raw = (match[1] ?? "").trim();
    const unquoted =
      (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
        ? raw.slice(1, -1).trim()
        : raw;
    return !unquoted.startsWith("#");
  });
}

function isAllowedSvgNamespace(namespaceUri: string | null, allowNullNamespace: boolean): boolean {
  return namespaceUri === SVG_NS || (allowNullNamespace && namespaceUri === null);
}

function isBlockedSvgAttributeName(attr: Attr): boolean {
  const name = attr.name.toLowerCase();
  const localName = attr.localName.toLowerCase();
  return (
    attr.namespaceURI === XMLNS_NS ||
    name === "xmlns" ||
    name.startsWith("xmlns:") ||
    name.startsWith("on") ||
    localName.startsWith("on") ||
    name === "style" ||
    localName === "style"
  );
}

function isSafeSvgAttribute(attr: Attr): boolean {
  if (isBlockedSvgAttributeName(attr)) {
    return false;
  }
  const name = attr.name.toLowerCase();
  const localName = attr.localName.toLowerCase();
  if (
    (name === "href" || name === "xlink:href" || localName === "href") &&
    !attr.value.trim().startsWith("#")
  ) {
    return false;
  }
  return !hasDisallowedUrlReference(attr.value);
}

function copySafeSvgAttributes(source: Element, target: Element): void {
  for (const attr of Array.from(source.attributes)) {
    if (!isSafeSvgAttribute(attr)) {
      continue;
    }
    if (attr.namespaceURI === null) {
      target.setAttribute(attr.name, attr.value);
    } else if (attr.namespaceURI === XLINK_NS || attr.namespaceURI === XML_NS) {
      target.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
    }
  }
}

function buildSanitizedSvgElement(source: Element, allowNullNamespace: boolean): Element {
  const target = document.createElementNS(SVG_NS, source.localName);
  copySafeSvgAttributes(source, target);
  for (const child of Array.from(source.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      target.appendChild(document.createTextNode(child.nodeValue ?? ""));
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) {
      continue;
    }
    const childElement = child instanceof Element ? child : null;
    if (
      childElement === null ||
      !isAllowedSvgNamespace(childElement.namespaceURI, allowNullNamespace) ||
      isForbiddenSvgElement(childElement)
    ) {
      continue;
    }
    target.appendChild(buildSanitizedSvgElement(childElement, allowNullNamespace));
  }
  return target;
}

function renderSvg(svg: string): void {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const rootElement = doc.documentElement;
  const allowNullNamespace = rootElement.namespaceURI === null;
  if (
    rootElement.localName !== "svg" ||
    !isAllowedSvgNamespace(rootElement.namespaceURI, allowNullNamespace) ||
    doc.getElementsByTagNameNS("*", "parsererror").length > 0
  ) {
    throw new Error("Invalid SVG visualization");
  }
  const sanitizedSvg = buildSanitizedSvgElement(rootElement, allowNullNamespace);
  destroyChart();
  content.replaceChildren();
  const container = document.createElement("div");
  container.className = "svg-container";
  container.appendChild(sanitizedSvg);
  content.appendChild(container);
}

function setSubmitting(pending: boolean): void {
  submissionPending = pending;
  sendButton.disabled = pending;
  for (const failed of failedMessages) {
    failed.retryButton.disabled = pending;
  }
}

function addFailedMessage(text: string): void {
  const row = document.createElement("div");
  row.className = "retry-row";
  const label = document.createElement("span");
  label.className = "retry-text";
  label.textContent = text;
  const retryButton = document.createElement("button");
  retryButton.type = "button";
  retryButton.textContent = "Retry";
  const dismissButton = document.createElement("button");
  dismissButton.type = "button";
  dismissButton.textContent = "Dismiss";
  const failed: FailedMessage = { row, retryButton };
  retryButton.addEventListener("click", () => {
    sendUserMessage(text, { failed });
  });
  dismissButton.addEventListener("click", () => removeFailedMessage(failed));
  row.append(label, retryButton, dismissButton);
  failedMessages.push(failed);
  retryButton.disabled = submissionPending;
  retryList.hidden = false;
  retryList.appendChild(row);
}

function removeFailedMessage(failed: FailedMessage): void {
  const index = failedMessages.indexOf(failed);
  if (index !== -1) {
    failedMessages.splice(index, 1);
  }
  failed.row.remove();
  retryList.hidden = failedMessages.length === 0;
}

interface SendUserMessageOptions {
  restoreDraft?: string;
  failed?: FailedMessage;
  retryOnFailure?: boolean;
}

function handleSendFailure(reason: string, text: string, options: SendUserMessageOptions): void {
  setSendStatus(`Failed: ${reason}`);
  if (options.failed !== undefined) {
    return;
  }
  if (options.restoreDraft !== undefined) {
    if (messageInput.value === "") {
      messageInput.value = options.restoreDraft;
    } else {
      addFailedMessage(text);
    }
    return;
  }
  if (options.retryOnFailure === true) {
    addFailedMessage(text);
  }
}

function sendUserMessage(text: string, options: SendUserMessageOptions = {}): void {
  if (submissionPending) {
    return;
  }
  setSubmitting(true);
  setSendStatus("Sending...");
  Promise.resolve()
    .then(() => app.sendMessage({ role: "user", content: [{ type: "text", text }] }))
    .then((result) => {
      if (result.isError === true) {
        handleSendFailure("host rejected the message", text, options);
      } else {
        if (options.failed !== undefined) {
          removeFailedMessage(options.failed);
        }
        setSendStatus("Sent!", 2000);
      }
      setSubmitting(false);
    })
    .catch((error: unknown) => {
      handleSendFailure(errorMessage(error), text, options);
      setSubmitting(false);
    });
}

function activateChoice(target: Element | null): void {
  if (target === null) {
    return;
  }
  const choice = target.getAttribute("data-choice");
  if (choice === null || choice.length === 0) {
    return;
  }
  const labelText = target.querySelector("text")?.textContent ?? target.textContent;
  const label = nonEmptyText(labelText.trim(), choice);
  sendUserMessage(`Chose: ${label}`, { retryOnFailure: true });
}

content.addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) {
    return;
  }
  activateChoice(event.target.closest("[data-choice]"));
});

content.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") {
    return;
  }
  if (!(event.target instanceof Element)) {
    return;
  }
  const choice = event.target.closest("[data-choice]");
  if (choice === null) {
    return;
  }
  event.preventDefault();
  if (event.repeat) {
    return;
  }
  activateChoice(choice);
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (submissionPending) {
    return;
  }
  const draft = messageInput.value;
  const text = draft.trim();
  if (text.length === 0) {
    return;
  }
  messageInput.value = "";
  sendUserMessage(text, { restoreDraft: draft });
});

function renderContent(rendered: ReturnType<typeof extractContent>): void {
  if (!rendered) {
    return;
  }
  try {
    if (rendered.type === "svg") {
      renderSvg(rendered.svg);
    } else {
      renderChart(rendered.chart);
    }
    clearCancelStatus();
  } catch (error) {
    renderError(errorMessage(error));
  }
}

function resultErrorText(blocks: readonly unknown[] | undefined): string {
  const texts: string[] = [];
  for (const block of blocks ?? []) {
    if (
      typeof block === "object" &&
      block !== null &&
      "type" in block &&
      block.type === "text" &&
      "text" in block &&
      typeof block.text === "string"
    ) {
      texts.push(block.text);
    }
  }
  const text = texts.join("\n").trim();
  return text.length === 0 ? "Tool call failed" : text;
}

function markStreamSettled(streamId: string | undefined): void {
  if (streamId === undefined) {
    return;
  }
  settledStreamIds.add(streamId);
  if (settledStreamIds.size > 64) {
    const oldest = settledStreamIds.values().next().value;
    if (oldest !== undefined) {
      settledStreamIds.delete(oldest);
    }
  }
}

function beginStream(streamId: string): void {
  if (streamId === activeStreamId || settledStreamIds.has(streamId)) {
    return;
  }
  activeStreamId = streamId;
  resultSettled = false;
  settledError = false;
}

function syncStreamContext(hostContext: Record<string, unknown> | undefined): void {
  const streamContext = getUiStreamHostContext(hostContext);
  if (streamContext !== undefined) {
    beginStream(streamContext.streamId);
    return;
  }
  if (hostContext !== undefined && hostContext[UI_STREAM_HOST_CONTEXT_KEY] === null) {
    activeStreamId = undefined;
  }
}

function streamEnvelopeId(structuredContent: unknown): string | undefined {
  if (
    typeof structuredContent !== "object" ||
    structuredContent === null ||
    Array.isArray(structuredContent) ||
    !(UI_STREAM_STRUCTURED_CONTENT_KEY in structuredContent)
  ) {
    return undefined;
  }
  const envelope: unknown = structuredContent[UI_STREAM_STRUCTURED_CONTENT_KEY];
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
    return undefined;
  }
  if (
    "streamId" in envelope &&
    typeof envelope.streamId === "string" &&
    envelope.streamId.length > 0
  ) {
    return envelope.streamId;
  }
  return undefined;
}

app.addEventListener("hostcontextchanged", (context) => {
  syncStreamContext(context);
});

app.setNotificationHandler(
  UI_STREAM_RESULT_PATCH_METHOD,
  { params: uiStreamResultPatchNotificationSchema.shape.params },
  (params) => {
    const patchStreamId = streamEnvelopeId(params.structuredContent);
    if (patchStreamId !== undefined) {
      if (settledStreamIds.has(patchStreamId)) {
        return;
      }
      beginStream(patchStreamId);
    }
    if (settledError || resultSettled) {
      return;
    }
    renderContent(extractContent(params));
  },
);

app.addEventListener("toolresult", (result) => {
  markStreamSettled(activeStreamId);
  markStreamSettled(streamEnvelopeId(result.structuredContent));
  resultSettled = true;
  settledError = result.isError === true;
  if (settledError) {
    renderError(resultErrorText(result.content));
    return;
  }
  renderContent(extractContent(result));
});

app.addEventListener("toolcancelled", ({ reason }) => {
  if (resultSettled && !settledError) {
    resultSettled = false;
  }
  setCancelStatus(
    reason === undefined || reason.length === 0 ? "Cancelled" : `Cancelled: ${reason}`,
  );
});

app.addEventListener("toolinput", ({ arguments: args }) => {
  settledError = false;
  resultSettled = false;
  if (!args) {
    return;
  }
  try {
    const chart = parseChartInput(args);
    if (chart) {
      renderChart(chart);
      clearCancelStatus();
    }
  } catch (error) {
    renderError(errorMessage(error));
  }
});

app.onteardown = async () => {
  cleanup();
  return {};
};

window.addEventListener("pagehide", (event) => {
  if (!event.persisted) {
    cleanup();
  }
});

app
  .connect(new PostMessageTransport(window.parent, window.parent))
  .then(() => {
    syncStreamContext(app.getHostContext());
  })
  .catch((err: unknown) => {
    renderError(`Connection failed: ${errorMessage(err)}`);
  });
