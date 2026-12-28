import { App, PostMessageTransport } from "@modelcontextprotocol/ext-apps";
import Chart, { type ChartType } from "chart.js/auto";
import {
  UI_STREAM_RESULT_PATCH_METHOD,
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

let chartInstance: Chart<ChartType, unknown> | null = null;
let submissionPending = false;
let statusTimer: ReturnType<typeof setTimeout> | undefined;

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

function setStatus(message: string, clearAfterMs?: number): void {
  if (statusTimer !== undefined) {
    clearTimeout(statusTimer);
    statusTimer = undefined;
  }
  status.textContent = message;
  if (clearAfterMs !== undefined) {
    statusTimer = setTimeout(() => {
      statusTimer = undefined;
      status.textContent = "";
    }, clearAfterMs);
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

  try {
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
  } catch (error) {
    renderError(errorMessage(error));
  }
}

function renderSvg(svg: string): void {
  destroyChart();
  content.replaceChildren();
  const container = document.createElement("div");
  container.className = "svg-container";
  container.innerHTML = svg;
  content.appendChild(container);
}

function sendUserMessage(text: string, restoreDraft?: string): void {
  if (submissionPending) {
    return;
  }
  submissionPending = true;
  sendButton.disabled = true;
  setStatus("Sending...");
  const finishSend = () => {
    submissionPending = false;
    sendButton.disabled = false;
  };
  Promise.resolve()
    .then(() => app.sendMessage({ role: "user", content: [{ type: "text", text }] }))
    .then((result) => {
      if (result.isError === true) {
        setStatus("Failed: host rejected the message");
        if (restoreDraft !== undefined && messageInput.value === "") {
          messageInput.value = restoreDraft;
        }
      } else {
        setStatus("Sent!", 2000);
      }
      finishSend();
    })
    .catch((error: unknown) => {
      setStatus(`Failed: ${errorMessage(error)}`);
      if (restoreDraft !== undefined && messageInput.value === "") {
        messageInput.value = restoreDraft;
      }
      finishSend();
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
  sendUserMessage(`Chose: ${label}`);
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
  sendUserMessage(text, draft);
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

app.setNotificationHandler(
  UI_STREAM_RESULT_PATCH_METHOD,
  { params: uiStreamResultPatchNotificationSchema.shape.params },
  (params) => {
    renderContent(extractContent(params));
  },
);

app.addEventListener("toolresult", (result) => {
  if (result.isError === true) {
    renderError(resultErrorText(result.content));
    return;
  }
  renderContent(extractContent(result));
});

app.addEventListener("toolcancelled", ({ reason }) => {
  setStatus(reason === undefined || reason.length === 0 ? "Cancelled" : `Cancelled: ${reason}`);
});

app.addEventListener("toolinput", ({ arguments: args }) => {
  if (!args) {
    return;
  }
  try {
    const chart = parseChartInput(args);
    if (chart) {
      renderChart(chart);
    }
  } catch (error) {
    renderError(errorMessage(error));
  }
});

app.connect(new PostMessageTransport(window.parent, window.parent)).catch((err: unknown) => {
  renderError(`Connection failed: ${errorMessage(err)}`);
});
