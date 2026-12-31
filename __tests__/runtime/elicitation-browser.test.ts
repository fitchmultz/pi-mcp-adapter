import assert from "node:assert/strict";
import type { ElicitRequest } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { handleElicitationRequest } from "../../elicitation-handler.ts";
import { createElicitationPanel, createElicitationUi } from "./fixtures/elicitation-ui.ts";

function urlRequest(url = "https://checkout.example.com/authorize?state=a%2Fb"): ElicitRequest {
  return {
    method: "elicitation/create",
    params: {
      mode: "url",
      message: "Authorize the payment provider",
      elicitationId: "payment-1",
      url,
    },
  };
}

describe("MCP browser elicitation", () => {
  it.each([
    ["Decline", "decline"],
    [undefined, "cancel"],
  ] as const)("does not open a URL when selection %s means %s", async (answer, action) => {
    const ui = createElicitationUi([answer]);
    const openBrowser = vi.fn<(url: string) => Promise<void>>();
    await expect(
      handleElicitationRequest(
        { serverName: "payments", ui, allowUrl: true, openBrowser },
        urlRequest(),
      ),
    ).resolves.toEqual({ action });
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it("shows the server, host, and normalized URL before opening that same URL", async () => {
    const onUrlAccepted = vi.fn<(id: string) => void>();
    const openBrowser = vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined);
    const ui = createElicitationUi(["Open"]);
    const url = "https://checkout.example.com/authorize?state=a%2Fb";

    await expect(
      handleElicitationRequest(
        { serverName: "payments", ui, allowUrl: true, onUrlAccepted, openBrowser },
        urlRequest("  https://CHECKOUT.example.com:443/authorize?state=a%2Fb  "),
      ),
    ).resolves.toEqual({ action: "accept" });

    const consent = ui.select.mock.calls[0]?.[0];
    expect(consent).toContain("Server: payments");
    expect(consent).toContain("Host: checkout.example.com");
    expect(consent).toContain(`Full URL: ${url}`);
    expect(openBrowser).toHaveBeenCalledExactlyOnceWith(url);
    expect(onUrlAccepted).toHaveBeenCalledExactlyOnceWith("payment-1");
  });

  it.each([
    { label: "disabled URL capability", allowUrl: false, url: "https://example.com" },
    { label: "unsafe scheme", allowUrl: true, url: "file:///etc/passwd" },
  ])("rejects $label before showing a dialog or opening the browser", async ({ allowUrl, url }) => {
    const ui = createElicitationUi();
    const openBrowser = vi.fn<(url: string) => Promise<void>>();

    await expect(
      handleElicitationRequest(
        { serverName: "payments", ui, allowUrl, openBrowser },
        urlRequest(url),
      ),
    ).rejects.toMatchObject({ code: -32602 });
    expect(ui.select).not.toHaveBeenCalled();
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it("cancels when the user dismisses a failed browser launch", async () => {
    const ui = createElicitationUi(["Open"]);
    const openBrowser = vi
      .fn<(url: string) => Promise<void>>()
      .mockRejectedValue(new Error("no browser"));

    await expect(
      handleElicitationRequest(
        { serverName: "payments", ui, allowUrl: true, openBrowser },
        urlRequest(),
      ),
    ).resolves.toEqual({ action: "cancel" });
    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("no browser"), "error");
  });

  it("shows failed launch details in the auth dialog and opens the same URL on retry", async () => {
    const panel = await createElicitationPanel();
    const url = "https://checkout.example.com/authorize?state=retry";
    const openBrowser = vi
      .fn<(url: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("no browser"))
      .mockResolvedValue(undefined);
    const onUrlAccepted = vi.fn<(id: string) => void>();
    const pending = handleElicitationRequest(
      { serverName: "payments", ui: panel.ui, allowUrl: true, openBrowser, onUrlAccepted },
      urlRequest(url),
    );

    const consent = await panel.wait();
    panel.input("\r");
    await panel.wait(consent);
    expect(panel.blocked()).toMatchObject({ kind: "auth" });
    const retry = panel.render();
    expect(retry).toContain("no browser");
    expect(retry).toContain("Host: checkout.example.com");
    expect(retry).toContain(`Full URL: ${url}`);
    expect(retry).toContain("> Retry");
    expect(retry).toContain("Cancel");
    panel.input("\r");

    await expect(pending).resolves.toEqual({ action: "accept" });
    expect(openBrowser.mock.calls).toEqual([[url], [url]]);
    expect(onUrlAccepted).toHaveBeenCalledExactlyOnceWith("payment-1");
  });

  it.each([
    { width: 80, rows: 24 },
    { width: 80, rows: 16 },
    { width: 40, rows: 10 },
  ])(
    "scrolls a 1,450-character custom URL elicitation and keeps Decline reachable at $width x $rows",
    async ({ width, rows }) => {
      const panel = await createElicitationPanel({ width, rows });
      const openBrowser = vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined);
      const urlMiddle = "URL_MIDDLE_SEGMENT";
      const urlTail = "URL_TAIL_TOKEN";
      const url = `https://authorize.example.com/callback?${"x".repeat(688)}/${urlMiddle}/${"y".repeat(688)}/${urlTail}`;
      const pending = handleElicitationRequest(
        { serverName: "payments", ui: panel.ui, allowUrl: true, openBrowser },
        urlRequest(url),
      );
      await panel.wait();
      expect(panel.blocked()?.kind).toBe("auth");
      expect(panel.blocked()?.message).toContain("MCP Browser Request");
      let lines = panel.render().split("\n");
      expect(lines.join("\n")).toContain("Open");
      expect(lines.join("\n")).toContain("Decline");
      const frames: string[] = [];
      const capture = (rendered: string[]) => {
        frames.push(
          rendered
            .filter((line) => line.startsWith("│"))
            .map((line) => line.slice(1, -1).trim())
            .join(""),
        );
      };
      capture(lines);
      const indicator = (rendered: string[]) => {
        const match = /\b(\d+)-(\d+)\/(\d+)\b/.exec(rendered[0] ?? "");
        return match
          ? { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) }
          : undefined;
      };
      let info = indicator(lines);
      assert.ok(info);
      expect(info.start).toBe(1);
      for (let step = 0; step < 80 && info.end < info.total; step++) {
        panel.input("\x1b[6~");
        lines = panel.render().split("\n");
        capture(lines);
        const next = indicator(lines);
        assert.ok(next);
        info = next;
      }
      expect(info.end).toBe(info.total);
      const renderedFrames = frames.join("\n");
      expect(renderedFrames).toContain("https://authorize.example.com");
      expect(renderedFrames).toContain(urlMiddle);
      expect(renderedFrames).toContain(urlTail);
      panel.input("\x1b[B");
      lines = panel.render().split("\n");
      expect(lines.join("\n")).toContain("> Decline");
      panel.input("\r");
      await expect(pending).resolves.toEqual({ action: "decline" });
      expect(openBrowser).not.toHaveBeenCalled();
    },
  );

  it("does not accept when the runtime stops during browser launch", async () => {
    const controller = new AbortController();
    const onUrlAccepted = vi.fn<(id: string) => void>();
    const launch = Promise.withResolvers<undefined>();
    const opened = Promise.withResolvers<undefined>();
    const openBrowser = () => {
      opened.resolve(undefined);
      return launch.promise;
    };
    const ui = createElicitationUi(["Open"]);
    const pending = handleElicitationRequest(
      {
        serverName: "payments",
        ui,
        allowUrl: true,
        openBrowser,
        onUrlAccepted,
        signal: controller.signal,
      },
      urlRequest(),
    );

    await opened.promise;
    controller.abort(new Error("session ended"));
    launch.resolve(undefined);
    await expect(pending).resolves.toEqual({ action: "cancel" });
    expect(onUrlAccepted).not.toHaveBeenCalled();
    expect(ui.notify).not.toHaveBeenCalled();
  });
});
