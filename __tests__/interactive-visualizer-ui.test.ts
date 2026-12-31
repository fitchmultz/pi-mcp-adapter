import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import {
  UI_STREAM_HOST_CONTEXT_KEY,
  UI_STREAM_RESULT_PATCH_METHOD,
  UI_STREAM_STRUCTURED_CONTENT_KEY,
} from "../ui-stream-types.ts";
import { openVisualizer } from "./interactive-visualizer-ui-fixture.ts";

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
  await vi.waitFor(() => expect(host.document.querySelector(".svg-container svg")).not.toBeNull());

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
});

it.each(["<SVG><circle r='4' /></SVG>", "<svg><unclosed>", "<html><body>nope</body></html>"])(
  "rejects invalid SVG from a tool: %s",
  async (svg) => {
    const host = await openVisualizer();
    host.notify("ui/notifications/tool-result", { content: [], structuredContent: { svg } });
    await vi.waitFor(() =>
      expect(host.document.querySelector(".error")?.textContent).toBe("Invalid SVG visualization"),
    );
  },
);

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
  await setImmediate();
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
  await setImmediate();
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
  await setImmediate();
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
