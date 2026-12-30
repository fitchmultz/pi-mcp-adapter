import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM, VirtualConsole, type DOMWindow } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UI_STREAM_HOST_CONTEXT_KEY,
  UI_STREAM_RESULT_PATCH_METHOD,
  UI_STREAM_STRUCTURED_CONTENT_KEY,
} from "../ui-stream-types.ts";
import { parseChartSpecInput } from "../examples/interactive-visualizer/src/ui/chart-content.ts";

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
  responses: Record<string, unknown>[];
  getResizeObserverDisconnects: () => number;
  respond: (id: RpcRequest["id"], result: unknown) => void;
  reject: (id: RpcRequest["id"], message: string) => void;
  requestHost: (id: RpcRequest["id"], method: string, params?: unknown) => void;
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

  it("sanitizes unsafe SVG elements and attributes while preserving interactive choices", async () => {
    const host = await openVisualizer();
    const maliciousSvg = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)">',
      "<script>window.__xss = true;</script>",
      "<style>body { display: none; }</style>",
      "<foreignObject><div>html</div></foreignObject>",
      '<img xmlns="http://www.w3.org/1999/xhtml" src="https://evil.example/pixel.png" onerror="alert(1)" />',
      '<meta xmlns="http://www.w3.org/1999/xhtml" http-equiv="refresh" content="0;url=https://evil.example" />',
      '<iframe src="https://evil.example"></iframe>',
      '<object data="https://evil.example"></object>',
      '<embed src="https://evil.example" />',
      '<animate attributeName="x" to="10" />',
      '<animateTransform attributeName="transform" />',
      '<set attributeName="href" to="javascript:alert(1)" />',
      '<defs><circle id="badge" r="4" /><linearGradient id="grad" /></defs>',
      '<rect id="styled-rect" width="10" height="10" style="background-image:url(https://evil.example/x.png)" fill="url(#grad)" stroke="url(https://evil.example/s.svg#p)" filter="url(https://evil.example/f.svg#x)" />',
      '<use id="safe-use" href="#badge" />',
      '<use id="bad-use" href="https://evil.example/a.svg#x" xlink:href="javascript:alert(1)" />',
      '<a id="bad-link" href="javascript:alert(1)" onclick="alert(1)">bad</a>',
      '<g role="button" tabindex="0" data-choice="pick" aria-label="Pick the lock" onclick="evil()"><text>Pick the lock</text></g>',
      "</svg>",
    ].join("");

    host.notify("ui/notifications/tool-result", {
      content: [],
      structuredContent: { svg: maliciousSvg },
    });
    await vi.waitFor(() =>
      expect(host.document.querySelector(".svg-container svg")).not.toBeNull(),
    );

    const svg = host.document.querySelector(".svg-container svg");
    assert(svg !== null);
    expect(svg.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(svg.getAttribute("onload")).toBeNull();
    expect(
      svg.querySelector(
        "script, style, foreignObject, img, meta, iframe, object, embed, animate, animateTransform, set",
      ),
    ).toBeNull();
    const styledRect = host.document.getElementById("styled-rect");
    assert(styledRect !== null);
    expect(styledRect.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(styledRect.getAttribute("style")).toBeNull();
    expect(styledRect.getAttribute("fill")).toBe("url(#grad)");
    expect(styledRect.getAttribute("stroke")).toBeNull();
    expect(styledRect.getAttribute("filter")).toBeNull();
    expect(host.document.getElementById("safe-use")?.getAttribute("href")).toBe("#badge");
    const badUse = host.document.getElementById("bad-use");
    expect(badUse?.getAttribute("href")).toBeNull();
    expect(badUse?.getAttribute("xlink:href")).toBeNull();
    const badLink = host.document.getElementById("bad-link");
    expect(badLink?.getAttribute("href")).toBeNull();
    expect(badLink?.getAttribute("onclick")).toBeNull();

    const choice = svg.querySelector('[data-choice="pick"]');
    assert(choice !== null);
    expect(choice.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(choice.getAttribute("role")).toBe("button");
    expect(choice.getAttribute("tabindex")).toBe("0");
    expect(choice.getAttribute("onclick")).toBeNull();

    host.notify("ui/notifications/tool-result", {
      content: [],
      structuredContent: {
        svg: '<svg id="no-xmlns"><circle id="no-xmlns-circle" r="5" /><img xmlns="http://www.w3.org/1999/xhtml" src="x" /></svg>',
      },
    });
    await vi.waitFor(() => expect(host.document.getElementById("no-xmlns")).not.toBeNull());
    const unprefixed = host.document.getElementById("no-xmlns");
    const unprefixedCircle = host.document.getElementById("no-xmlns-circle");
    expect(unprefixed?.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(unprefixedCircle?.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(unprefixed?.querySelector("img")).toBeNull();

    host.notify("ui/notifications/tool-result", {
      content: [],
      structuredContent: { svg: "<SVG><circle r='4' /></SVG>" },
    });
    await vi.waitFor(() =>
      expect(host.document.querySelector(".error")?.textContent).toBe("Invalid SVG visualization"),
    );

    host.notify("ui/notifications/tool-result", {
      content: [],
      structuredContent: { svg: "<svg><unclosed>" },
    });
    await vi.waitFor(() =>
      expect(host.document.querySelector(".error")?.textContent).toBe("Invalid SVG visualization"),
    );

    host.notify("ui/notifications/tool-result", {
      content: [],
      structuredContent: { svg: "<html><body>nope</body></html>" },
    });
    await vi.waitFor(() =>
      expect(host.document.querySelector(".error")?.textContent).toBe("Invalid SVG visualization"),
    );
  });

  it("gates late stream frames after settlement and resets on toolinput or a new streamId", async () => {
    const host = await openVisualizer();
    host.notify("ui/notifications/host-context-changed", {
      [UI_STREAM_HOST_CONTEXT_KEY]: {
        mode: "stream-first",
        streamId: "stream-1",
        intermediateResultPatches: true,
        partialInput: false,
      },
    });
    host.notify("ui/notifications/tool-result", {
      isError: true,
      content: [{ type: "text", text: "Upstream failure" }],
    });
    await vi.waitFor(() =>
      expect(host.document.querySelector(".error")?.textContent).toBe("Upstream failure"),
    );

    host.notify(UI_STREAM_RESULT_PATCH_METHOD, {
      structuredContent: { svg: '<svg id="after-error"></svg>' },
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(host.document.getElementById("after-error")).toBeNull();
    expect(host.document.querySelector(".error")?.textContent).toBe("Upstream failure");

    // Reused stream-first call starts via host-context-changed without toolinput.
    host.notify("ui/notifications/host-context-changed", {
      [UI_STREAM_HOST_CONTEXT_KEY]: {
        mode: "stream-first",
        streamId: "stream-2",
        intermediateResultPatches: true,
        partialInput: false,
      },
    });
    host.notify(UI_STREAM_RESULT_PATCH_METHOD, {
      structuredContent: {
        [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
          frameType: "patch",
          phase: "structure",
          status: "ok",
        },
        svg: '<svg id="reused-stream-patch"></svg>',
      },
    });
    await vi.waitFor(() =>
      expect(host.document.getElementById("reused-stream-patch")).not.toBeNull(),
    );

    // Late frame belonging to settled stream-1 is still ignored during stream-2.
    host.notify(UI_STREAM_RESULT_PATCH_METHOD, {
      structuredContent: {
        [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
          streamId: "stream-1",
          sequence: 9,
          frameType: "final",
          phase: "settled",
          status: "ok",
        },
        svg: '<svg id="stale-stream-1"></svg>',
      },
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(host.document.getElementById("stale-stream-1")).toBeNull();

    // Once stream-2 settles, late patch/checkpoint/final/envelope-less frames are all ignored.
    host.notify("ui/notifications/tool-result", {
      content: [],
      structuredContent: { svg: '<svg id="settled"></svg>' },
    });
    await vi.waitFor(() => expect(host.document.getElementById("settled")).not.toBeNull());

    for (const [id, frameType] of [
      ["late-patch", "patch"],
      ["late-checkpoint", "checkpoint"],
      ["late-final", "final"],
    ] as const) {
      host.notify(UI_STREAM_RESULT_PATCH_METHOD, {
        structuredContent: {
          [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
            frameType,
            phase: "settled",
            status: "ok",
          },
          svg: `<svg id="${id}"></svg>`,
        },
      });
    }
    host.notify(UI_STREAM_RESULT_PATCH_METHOD, {
      structuredContent: { svg: '<svg id="late-envelopeless"></svg>' },
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(host.document.getElementById("late-patch")).toBeNull();
    expect(host.document.getElementById("late-checkpoint")).toBeNull();
    expect(host.document.getElementById("late-final")).toBeNull();
    expect(host.document.getElementById("late-envelopeless")).toBeNull();
    expect(host.document.getElementById("settled")).not.toBeNull();

    // A new streamId carried directly on a patch resets settlement without toolinput.
    host.notify(UI_STREAM_RESULT_PATCH_METHOD, {
      structuredContent: {
        [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
          streamId: "stream-3",
          sequence: 0,
          frameType: "patch",
          phase: "structure",
          status: "ok",
        },
        svg: '<svg id="stream-3-patch"></svg>',
      },
    });
    await vi.waitFor(() => expect(host.document.getElementById("stream-3-patch")).not.toBeNull());

    // toolinput also resets settlement.
    host.notify("ui/notifications/tool-result", {
      content: [],
      structuredContent: { svg: '<svg id="settled-3"></svg>' },
    });
    await vi.waitFor(() => expect(host.document.getElementById("settled-3")).not.toBeNull());
    host.notify("ui/notifications/tool-input", { arguments: {} });
    host.notify(UI_STREAM_RESULT_PATCH_METHOD, {
      structuredContent: {
        [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
          frameType: "patch",
          phase: "structure",
          status: "ok",
        },
        svg: '<svg id="fresh-patch"></svg>',
      },
    });
    await vi.waitFor(() => expect(host.document.getElementById("fresh-patch")).not.toBeNull());
  });

  it("queues a retry row when an SVG choice message fails", async () => {
    const host = await openVisualizer();
    host.notify("ui/notifications/tool-result", {
      content: [],
      structuredContent: {
        svg: '<svg xmlns="http://www.w3.org/2000/svg"><g role="button" tabindex="0" data-choice="pick"><text>Pick the lock</text></g></svg>',
      },
    });
    await vi.waitFor(() =>
      expect(host.document.querySelector('[data-choice="pick"]')).not.toBeNull(),
    );

    const choice = host.document.querySelector('[data-choice="pick"]');
    assert(choice !== null);
    choice.dispatchEvent(new host.window.MouseEvent("click", { bubbles: true }));
    const first = await waitForRequest(host, "ui/message");
    expect(first.params).toEqual({
      role: "user",
      content: [{ type: "text", text: "Chose: Pick the lock" }],
    });

    host.reject(first.id, "network down");
    await vi.waitFor(() => expect(host.status.textContent).toBe("Failed: network down"));
    expect(retryRows(host)).toHaveLength(1);
    expect(retryRow(host).querySelector(".retry-text")?.textContent).toBe("Chose: Pick the lock");

    rowButton(host, retryRow(host), "Retry").click();
    const retried = await waitForRequest(host, "ui/message", 1);
    expect(retried.params).toEqual({
      role: "user",
      content: [{ type: "text", text: "Chose: Pick the lock" }],
    });
    host.respond(retried.id, {});
    await vi.waitFor(() => expect(retryRows(host)).toHaveLength(0));
  });

  it("cleans up on ui/resource-teardown and non-persisted pagehide, preserving bfcache pagehide", async () => {
    const host = await openVisualizer();
    host.notify("ui/notifications/tool-input", {
      arguments: {
        type: "bar",
        title: "Teardown chart",
        labels: "A, B,",
        datasets: JSON.stringify([{ label: "series", data: [1, 2] }]),
      },
    });
    await vi.waitFor(() => expect(host.document.querySelector("canvas")).not.toBeNull());
    const disconnectsBefore = host.getResizeObserverDisconnects();

    const persistedHide = new host.window.Event("pagehide");
    Object.defineProperty(persistedHide, "persisted", { value: true });
    host.window.dispatchEvent(persistedHide);
    expect(host.getResizeObserverDisconnects()).toBe(disconnectsBefore);

    const nonPersistedHide = new host.window.Event("pagehide");
    Object.defineProperty(nonPersistedHide, "persisted", { value: false });
    host.window.dispatchEvent(nonPersistedHide);
    expect(host.getResizeObserverDisconnects()).toBeGreaterThan(disconnectsBefore);

    // Render another chart and verify ui/resource-teardown cleans it up and replies {}.
    host.notify("ui/notifications/tool-input", {
      arguments: {
        type: "bar",
        title: "Second chart",
        labels: "A, B",
        datasets: JSON.stringify([{ label: "series", data: [3, 4] }]),
      },
    });
    await vi.waitFor(() => expect(host.document.querySelector("canvas")).not.toBeNull());
    const disconnectsBeforeTeardown = host.getResizeObserverDisconnects();

    host.requestHost("teardown-1", "ui/resource-teardown", {});
    await vi.waitFor(() =>
      expect(host.responses.some((entry) => entry["id"] === "teardown-1")).toBe(true),
    );
    expect(host.responses.find((entry) => entry["id"] === "teardown-1")).toMatchObject({
      jsonrpc: "2.0",
      id: "teardown-1",
      result: {},
    });
    expect(host.getResizeObserverDisconnects()).toBeGreaterThan(disconnectsBeforeTeardown);
  });

  it("strips only trailing empty labels while preserving interior empty labels", () => {
    expect(
      parseChartSpecInput({
        type: "bar",
        labels: " A , , C ",
        datasets: JSON.stringify([{ label: "Rev", data: [1, 2, 3] }]),
      }).labels,
    ).toEqual(["A", "", "C"]);
    expect(
      parseChartSpecInput({
        type: "bar",
        labels: " A , B , ",
        datasets: JSON.stringify([{ label: "Rev", data: [1, 2] }]),
      }).labels,
    ).toEqual(["A", "B"]);
    expect(
      parseChartSpecInput({
        type: "bar",
        labels: "   ",
        datasets: "[]",
      }).labels,
    ).toEqual([]);
    expect(
      parseChartSpecInput({
        type: "bar",
        labels: " , , ",
        datasets: "[]",
      }).labels,
    ).toEqual([]);
  });
});
