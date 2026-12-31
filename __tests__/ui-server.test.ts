import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { SdkErrorCode } from "@modelcontextprotocol/client";
import { describe, expect, it, onTestFinished } from "vitest";
import { UiResourceHandler } from "../ui-resource-handler.ts";
import { startUiServer } from "../ui-server.ts";
import { hostConfiguration } from "./fixtures/host-document.ts";
import { request } from "./fixtures/strict-ui-boundaries-http.ts";
import { UiBoundaryWire } from "./fixtures/strict-ui-boundaries-wire.ts";
import {
  closeUiServer,
  connectUiPeer,
  openUiServer,
  sessionUrl,
  uiResource,
  uiServerOptions,
} from "./ui-server.fixtures.ts";

async function appUrl(handle: Awaited<ReturnType<typeof openUiServer>>): Promise<URL> {
  const host = await request(handle.url);
  expect(host.status).toBe(200);
  assert(typeof host.body === "string");
  const url = new URL("/ui-app", handle.url);
  url.searchParams.set("resource", hostConfiguration(host.body).uiResourceToken);
  return url;
}

describe("UI server host page and discovery", () => {
  it("starts on a Moshi-discoverable port and opens the authenticated host page", async () => {
    const handle = await startUiServer(uiServerOptions({ sessionToken: "custom-token-123" }));
    onTestFinished(() => closeUiServer(handle));
    expect(handle.port).toBeGreaterThanOrEqual(8377);
    expect(handle.port).toBeLessThanOrEqual(8396);
    expect(new URL(handle.url).searchParams.get("session")).toBe("custom-token-123");

    const host = await request(handle.url);
    expect(host.status).toBe(200);
    expect(host.headers["content-type"]).toContain("text/html");
    assert(typeof host.body === "string");
    expect(hostConfiguration(host.body).sessionToken).toBe("custom-token-123");
    expect(host.body).toContain("<title>MCP UI - test-server / test_tool</title>");
  });

  it.each([
    { method: "GET", host: "localhost", body: /Open the authenticated MCP UI URL shown by Pi/ },
    { method: "GET", host: "[::1]", body: /Open the authenticated MCP UI URL shown by Pi/ },
    { method: "HEAD", host: "localhost", body: /^$/ },
  ])(
    "serves a tokenless Moshi landing page for $method with Host $host",
    async ({ method, host, body }) => {
      const handle = await openUiServer();
      const res = await request(new URL("/", handle.url).href, {
        method,
        headers: { Host: `${host}:${handle.port}` },
      });

      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toContain("text/html");
      expect(res.body).toMatch(body);
      expect(res.body).not.toContain(handle.sessionToken);
    },
  );

  it("serves the JavaScript bundle used by the host page", async () => {
    const handle = await openUiServer();
    const res = await request(new URL("/app-bridge.bundle.js", handle.url).href);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("javascript");
    expect(res.headers["cache-control"]).toContain("max-age");
    expect(res.body).toBe(
      await readFile(new URL("../app-bridge.bundle.js", import.meta.url), "utf8"),
    );
  });
});

describe("UI server app resource", () => {
  it("keeps resource and session credentials scoped to their own routes", async () => {
    const handle = await openUiServer();
    const url = await appUrl(handle);
    const resourceToken = url.searchParams.get("resource");
    assert(resourceToken !== null && resourceToken !== "");
    expect((await request(url.href)).status).toBe(200);
    expect((await request(sessionUrl(handle, "/ui-app"))).status).toBe(403);

    const res = await request(new URL("/proxy/ui/heartbeat", handle.url).href, {
      method: "POST",
      body: { token: resourceToken, params: {} },
    });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ ok: false, error: "Invalid session" });
  });

  it("enforces metadata CSP and response-level sandboxing without modifying app HTML", async () => {
    const html = `<!-- decoy <head><meta http-equiv="Content-Security-Policy" content="default-src *"></head> -->
<!doctype html>
<html>
<head>
  <meta http-equiv="Content-Security-Policy" content="img-src https://images.example.com">
  <style>body { margin: 0; }</style>
</head>
<body>
  <script type="module">import "https://esm.sh/example";</script>
</body>
</html>`;
    const handle = await openUiServer({
      resource: uiResource({
        html,
        meta: {
          permissions: {},
          csp: {
            resourceDomains: ["https://esm.sh"],
            connectDomains: ["https://api.excalidraw.com"],
          },
        },
      }),
    });
    const res = await request((await appUrl(handle)).href);
    const csp = res.headers["content-security-policy"];

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(
      "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads",
    );
    expect(csp).not.toContain("allow-popups-to-escape-sandbox");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("script-src 'self' 'unsafe-inline' https://esm.sh");
    expect(csp).toContain("style-src 'self' 'unsafe-inline' https://esm.sh");
    expect(csp).toContain("connect-src https://api.excalidraw.com");
    expect(res.body).toBe(html);
  });

  it("drops malformed metadata domains before writing the CSP header", async () => {
    const invalid = ["https://c1.example.com\x80img-src", "https://emoji.example.com/😀"];
    const handle = await openUiServer({
      resource: uiResource({
        meta: {
          permissions: {},
          csp: { resourceDomains: ["https://safe.example.com", ...invalid] },
        },
      }),
    });
    const res = await request((await appUrl(handle)).href);
    expect(res.status).toBe(200);
    expect(res.headers["content-security-policy"]).toContain("https://safe.example.com");
    expect(res.headers["content-security-policy"]).not.toMatch(/c1\.example|emoji\.example/);
  });

  it.each([{}, { csp: {} }])("uses restrictive CSP defaults with metadata %j", async (meta) => {
    const handle = await openUiServer({
      resource: uiResource({ meta: { permissions: {}, ...meta } }),
    });
    const res = await request((await appUrl(handle)).href);
    expect(res.status).toBe(200);
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(res.headers["content-security-policy"]).toContain("connect-src 'none'");
    expect(res.headers["content-security-policy"]).toContain("script-src 'self' 'unsafe-inline'");
    expect(res.body).toBe("<h1>Test App</h1>");
  });

  async function readBlob(blob: string) {
    const peer = new UiBoundaryWire();
    peer.resourceResult = { contents: [{ uri: "ui://test/widget", mimeType: "text/html", blob }] };
    const { manager } = await connectUiPeer(peer);
    return new UiResourceHandler(manager).readUiResource("test-server", "ui://test/widget");
  }

  it.each([
    { label: "wrapped UTF-8", html: "<h1>🚀 Hello</h1>", wrap: true },
    {
      label: "multi-megabyte HTML",
      html: `<div>${"a".repeat(6 * 1024 * 1024)}</div>`,
      wrap: false,
    },
  ])("decodes $label from an MCP resource blob", async ({ html, wrap }) => {
    const base64 = Buffer.from(html).toString("base64");
    const resource = await readBlob(
      wrap ? `${base64.slice(0, 8)}\r\n \t${base64.slice(8)}` : base64,
    );
    expect(resource.html).toBe(html);
  });

  it.each([
    ["invalid alphabet", "not!valid!base64"],
    ["misplaced padding", "AA=A"],
  ])("rejects %s at the SDK resource boundary", async (_label, blob) => {
    await expect(readBlob(blob)).rejects.toMatchObject({
      cause: { code: SdkErrorCode.InvalidResult },
    });
  });

  it.each([
    ["invalid length", "abc"],
    ["noncanonical padding bits", "AB=="],
    ["invalid UTF-8", Buffer.from([0xff, 0xfe, 0x80]).toString("base64")],
  ])("rejects resource blobs with %s", async (_label, blob) => {
    await expect(readBlob(blob)).rejects.toThrow(/Invalid UI resource "ui:\/\/test\/widget":/);
  });
});
