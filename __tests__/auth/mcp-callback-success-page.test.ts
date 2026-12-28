import { JSDOM, VirtualConsole } from "jsdom";
import { afterEach, expect, it, vi, type MockInstance } from "vitest";
import {
  ensureCallbackServer,
  stopCallbackServer,
  waitForCallback,
} from "../../mcp-callback-server.ts";
import { getOAuthCallbackPath, getOAuthCallbackPort } from "../../mcp-oauth-provider.ts";

afterEach(async () => {
  await stopCallbackServer();
});

it("serves a neutral receipt page whose browser script closes the window after two seconds", async () => {
  await ensureCallbackServer();
  const callback = waitForCallback("success-page-state");
  const response = await fetch(
    `http://localhost:${getOAuthCallbackPort()}${getOAuthCallbackPath()}?code=page-code&state=success-page-state`,
  );
  expect(response.status).toBe(200);
  await expect(callback).resolves.toEqual({ code: "page-code" });
  const html = await response.text();

  // Execute the served bytes in jsdom's separate window realm, which has no Node globals.
  const scriptErrors: unknown[] = [];
  const scheduled: Array<{ fn: () => void; delayMs: number | undefined }> = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => scriptErrors.push(error));
  let close: MockInstance<() => void> | undefined;
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    virtualConsole,
    beforeParse(window) {
      close = vi.spyOn(window, "close");
      vi.spyOn(window, "setTimeout").mockImplementation(((
        handler: Parameters<typeof window.setTimeout>[0],
        delayMs?: number,
      ) => {
        if (typeof handler !== "function") {
          throw new TypeError("Expected function callback in setTimeout");
        }
        scheduled.push({
          fn: () => {
            Reflect.apply(handler, window, []);
          },
          delayMs,
        });
        return scheduled.length;
      }) as typeof window.setTimeout);
    },
  });
  try {
    expect(dom.window.document.title).toBe("Pi - Authorization Received");
    expect(scriptErrors).toEqual([]);
    expect(close?.mock.calls).toEqual([]);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.delayMs).toBe(2000);
    scheduled[0]?.fn();
    expect(scriptErrors).toEqual([]);
    expect(close?.mock.calls).toEqual([[]]);
  } finally {
    dom.window.close();
  }
});
