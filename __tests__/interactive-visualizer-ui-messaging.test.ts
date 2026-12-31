import assert from "node:assert/strict";
import { expect, it, vi } from "vitest";
import { UI_STREAM_RESULT_PATCH_METHOD } from "../ui-stream-types.ts";
import {
  openVisualizer,
  waitForRequest,
  type VisualizerHost,
} from "./interactive-visualizer-ui-fixture.ts";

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
  await vi.waitFor(() => expect(host.status.textContent).toBe("Failed: host rejected the message"));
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
