import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM, VirtualConsole, type DOMWindow } from "jsdom";
import { expect, onTestFinished, vi } from "vitest";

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

export interface VisualizerHost {
  window: DOMWindow;
  document: Document;
  input: HTMLInputElement;
  status: HTMLElement;
  requests: RpcRequest[];
  responses: Record<string, unknown>[];
  getResizeObserverDisconnects: () => number;
  respond: (id: RpcRequest["id"], result: unknown) => void;
  reject: (id: RpcRequest["id"], message: string) => void;
  requestHost: (id: RpcRequest["id"], method: string, params?: unknown) => void;
  notify: (method: string, params: unknown) => void;
  submit: (text: string) => void;
}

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

export async function openVisualizer(): Promise<VisualizerHost> {
  const requests: RpcRequest[] = [];
  const responses: Record<string, unknown>[] = [];
  let resizeObserverDisconnects = 0;
  const initialized: PromiseWithResolvers<void> = Promise.withResolvers();
  const virtualConsole = new VirtualConsole();
  const dom = new JSDOM(appHtml, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    url: "http://127.0.0.1/",
    virtualConsole,
    beforeParse(window) {
      window["ResizeObserver"] = class {
        observe(): void {
          // Layout is not exercised in jsdom.
        }
        unobserve(): void {
          // Layout is not exercised in jsdom.
        }
        disconnect(): void {
          resizeObserverDisconnects += 1;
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
        if (
          typeof method !== "string" &&
          (typeof id === "string" || typeof id === "number") &&
          ("result" in message || "error" in message)
        ) {
          responses.push(message);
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
  onTestFinished(() => window.close());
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
    responses,
    getResizeObserverDisconnects: () => resizeObserverDisconnects,
    respond(id, result) {
      dispatchMessage(window, { jsonrpc: "2.0", id, result });
    },
    reject(id, message) {
      dispatchMessage(window, { jsonrpc: "2.0", id, error: { code: -32603, message } });
    },
    requestHost(id, method, params = {}) {
      dispatchMessage(window, { jsonrpc: "2.0", id, method, params });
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
  return host;
}

export async function waitForRequest(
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
