import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM, VirtualConsole, type DOMWindow } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UI_STREAM_RESULT_PATCH_METHOD } from "../ui-stream-types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appHtml = readFileSync(
  join(__dirname, "..", "examples", "interactive-visualizer", "dist", "app.html"),
  "utf-8",
);

interface RpcRequest {
  id: string | number;
  method: string;
  params: unknown;
}

interface VisualizerHost {
  window: DOMWindow;
  document: Document;
  input: HTMLInputElement;
  status: HTMLElement;
  requests: RpcRequest[];
  respond: (id: RpcRequest["id"], result: unknown) => void;
  reject: (id: RpcRequest["id"], message: string) => void;
  notify: (method: string, params: unknown) => void;
  submit: (text: string) => void;
}

const hosts: VisualizerHost[] = [];

afterEach(() => {
  for (const host of hosts.splice(0)) {
    host.window.close();
  }
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function dispatchMessage(window: DOMWindow, data: unknown): void {
  const event = new window.MessageEvent("message", { data });
  Object.defineProperty(event, "source", { configurable: true, value: window });
  window.dispatchEvent(event);
}

function canvasContext(canvas: HTMLCanvasElement): object {
  const gradient = () => ({ addColorStop: () => {} });
  return new Proxy(
    {
      canvas,
      measureText: (text: string) => ({ width: text.length * 6 }),
      createLinearGradient: gradient,
      createRadialGradient: gradient,
      getLineDash: () => [],
    },
    {
      get(object, property) {
        const value: unknown = Reflect.get(object, property);
        return value === undefined ? () => {} : value;
      },
      set(object, property, value) {
        return Reflect.set(object, property, value);
      },
    },
  );
}

async function openVisualizer(): Promise<VisualizerHost> {
  const requests: RpcRequest[] = [];
  const initialized: PromiseWithResolvers<void> = Promise.withResolvers();
  const virtualConsole = new VirtualConsole();
  const dom = new JSDOM(appHtml, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    url: "http://127.0.0.1/",
    virtualConsole,
    beforeParse(window) {
      window.ResizeObserver = class {
        observe(): void {
          // Layout is not exercised in jsdom.
        }
        unobserve(): void {
          // Layout is not exercised in jsdom.
        }
        disconnect(): void {
          // Layout is not exercised in jsdom.
        }
      };
      Object.defineProperty(window.HTMLCanvasElement.prototype, "getContext", {
        configurable: true,
        value(contextId: unknown) {
          if (contextId !== "2d") {
            return null;
          }
          assert(this instanceof window.HTMLCanvasElement);
          return canvasContext(this);
        },
      });
      window.postMessage = (message: unknown) => {
        if (!isRecord(message)) {
          return;
        }
        const { method, id, params } = message;
        if (method === "ui/notifications/initialized") {
          initialized.resolve();
          return;
        }
        if (typeof method !== "string" || (typeof id !== "string" && typeof id !== "number")) {
          return;
        }
        const request: RpcRequest = { id, method, params };
        requests.push(request);
        if (method === "ui/initialize") {
          queueMicrotask(() => {
            dispatchMessage(window, {
              jsonrpc: "2.0",
              id: request.id,
              result: {
                protocolVersion: "2026-01-26",
                hostInfo: { name: "test-host", version: "1" },
                hostCapabilities: {},
                hostContext: {},
              },
            });
          });
        }
      };
    },
  });
  const { window } = dom;
  await initialized.promise;
  const input = window.document.querySelector("input");
  const status = window.document.querySelector(".status");
  assert(input instanceof window.HTMLInputElement);
  assert(status instanceof window.HTMLElement);
  const host: VisualizerHost = {
    window,
    document: window.document,
    input,
    status,
    requests,
    respond(id, result) {
      dispatchMessage(window, { jsonrpc: "2.0", id, result });
    },
    reject(id, message) {
      dispatchMessage(window, { jsonrpc: "2.0", id, error: { code: -32603, message } });
    },
    notify(method, params) {
      dispatchMessage(window, { jsonrpc: "2.0", method, params });
    },
    submit(text) {
      input.value = text;
      const form = window.document.querySelector("form");
      assert(form instanceof window.HTMLFormElement);
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    },
  };
  hosts.push(host);
  return host;
}

async function waitForRequest(
  host: VisualizerHost,
  method: string,
  occurrence = 0,
): Promise<RpcRequest> {
  await vi.waitFor(() => {
    expect(host.requests.filter((request) => request.method === method)).toHaveLength(
      occurrence + 1,
    );
  });
  const request = host.requests.filter((entry) => entry.method === method)[occurrence];
  assert(request !== undefined);
  return request;
}

function retryRows(host: VisualizerHost): HTMLElement[] {
  return [...host.document.querySelectorAll<HTMLElement>(".retry-row")];
}

function retryRow(host: VisualizerHost, index = 0): HTMLElement {
  const row = retryRows(host)[index];
  assert(row !== undefined);
  return row;
}

function rowButton(host: VisualizerHost, row: HTMLElement, text: string): HTMLButtonElement {
  const button = [...row.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === text,
  );
  assert(button instanceof host.window.HTMLButtonElement);
  return button;
}

describe("interactive visualizer UI", () => {
  it("restores a failed draft directly when the input is empty", async () => {
    const host = await openVisualizer();
    host.submit("draft message");
    const request = await waitForRequest(host, "ui/message");
    expect(request.params).toEqual({
      role: "user",
      content: [{ type: "text", text: "draft message" }],
    });
    host.input.value = "";
    host.reject(request.id, "offline");
    await vi.waitFor(() => expect(host.status.textContent).toBe("Failed: offline"));
    expect(host.input.value).toBe("draft message");
    expect(retryRows(host)).toHaveLength(0);
  });

  it("keeps a newer draft and retries a failed message until it succeeds or is dismissed", async () => {
    const host = await openVisualizer();
    host.submit("first message");
    const first = await waitForRequest(host, "ui/message");
    host.input.value = "newer draft";
    host.respond(first.id, { isError: true });
    await vi.waitFor(() =>
      expect(host.status.textContent).toBe("Failed: host rejected the message"),
    );
    expect(host.input.value).toBe("newer draft");
    expect(retryRows(host)).toHaveLength(1);

    host.submit("newer draft");
    const newer = await waitForRequest(host, "ui/message", 1);
    expect(newer.params).toEqual({
      role: "user",
      content: [{ type: "text", text: "newer draft" }],
    });
    host.respond(newer.id, {});
    await vi.waitFor(() => expect(host.status.textContent).toBe("Sent!"));
    expect(retryRows(host)).toHaveLength(1);

    host.input.value = "keep typing";
    rowButton(host, retryRow(host), "Retry").click();
    const retried = await waitForRequest(host, "ui/message", 2);
    expect(retried.params).toEqual({
      role: "user",
      content: [{ type: "text", text: "first message" }],
    });
    host.reject(retried.id, "still offline");
    await vi.waitFor(() => expect(host.status.textContent).toBe("Failed: still offline"));
    expect(retryRows(host)).toHaveLength(1);
    expect(host.input.value).toBe("keep typing");

    rowButton(host, retryRow(host), "Retry").click();
    const succeeded = await waitForRequest(host, "ui/message", 3);
    host.respond(succeeded.id, {});
    await vi.waitFor(() => expect(retryRows(host)).toHaveLength(0));
    expect(host.input.value).toBe("keep typing");

    host.submit("another message");
    const dismissedRequest = await waitForRequest(host, "ui/message", 4);
    host.input.value = "untouched draft";
    host.reject(dismissedRequest.id, "failed again");
    await vi.waitFor(() => expect(retryRows(host)).toHaveLength(1));
    rowButton(host, retryRow(host), "Dismiss").click();
    expect(retryRows(host)).toHaveLength(0);
    expect(host.input.value).toBe("untouched draft");
  });

  it("clears visualization cancellation on the next successful frame independently of send status", async () => {
    const host = await openVisualizer();
    host.notify("ui/notifications/tool-cancelled", {});
    await vi.waitFor(() => expect(host.status.textContent).toBe("Cancelled"));
    host.notify("ui/notifications/tool-result", {
      content: [],
      structuredContent: { svg: '<svg><circle r="4" /></svg>' },
    });
    await vi.waitFor(() => expect(host.document.querySelector(".svg-container")).not.toBeNull());
    expect(host.status.textContent).toBe("");

    host.notify("ui/notifications/tool-cancelled", { reason: "timeout" });
    await vi.waitFor(() => expect(host.status.textContent).toBe("Cancelled: timeout"));
    host.notify(UI_STREAM_RESULT_PATCH_METHOD, {
      structuredContent: { svg: '<svg id="patched"></svg>' },
    });
    await vi.waitFor(() => expect(host.document.getElementById("patched")).not.toBeNull());
    expect(host.status.textContent).toBe("");

    host.notify("ui/notifications/tool-cancelled", {});
    await vi.waitFor(() => expect(host.status.textContent).toBe("Cancelled"));
    host.notify("ui/notifications/tool-input", {
      arguments: {
        type: "bar",
        title: "Input chart",
        labels: "A",
        datasets: JSON.stringify([{ label: "series", data: [1] }]),
      },
    });
    await vi.waitFor(() => expect(host.document.querySelector("canvas")).not.toBeNull());
    expect(host.status.textContent).toBe("");

    host.submit("pending message");
    await waitForRequest(host, "ui/message");
    expect(host.status.textContent).toBe("Sending...");
    host.notify("ui/notifications/tool-cancelled", { reason: "stop" });
    await vi.waitFor(() => expect(host.status.textContent).toBe("Cancelled: stop"));
    host.notify(UI_STREAM_RESULT_PATCH_METHOD, {
      structuredContent: { svg: '<svg id="cleared"></svg>' },
    });
    await vi.waitFor(() => expect(host.document.getElementById("cleared")).not.toBeNull());
    expect(host.status.textContent).toBe("Sending...");
  });
});
