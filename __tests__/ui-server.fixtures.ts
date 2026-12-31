import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { onTestFinished } from "vitest";
import { ConsentManager } from "../consent-manager.ts";
import { McpServerManager } from "../server-manager.ts";
import type { UiResourceContent } from "../ui-resource-meta.ts";
import { startUiServer, type UiServerHandle, type UiServerOptions } from "../ui-server.ts";
import { connectSSE, request } from "./fixtures/strict-ui-boundaries-http.ts";
import { UiBoundaryWire, connectUiBoundaryWire } from "./fixtures/strict-ui-boundaries-wire.ts";

export function uiResource(overrides: Partial<UiResourceContent> = {}): UiResourceContent {
  return {
    uri: "ui://test/widget",
    html: "<h1>Test App</h1>",
    mimeType: "text/html",
    meta: { permissions: {} },
    ...overrides,
  };
}

export async function closeUiServer(handle: UiServerHandle | null | undefined): Promise<void> {
  const ref = handle?.getSessionMessages().historyRef;
  try {
    handle?.close("test-cleanup");
  } finally {
    if (ref !== undefined && ref !== "") {
      await rm(dirname(ref), { recursive: true, force: true });
    }
  }
}

export function uiServerOptions(overrides: Partial<UiServerOptions> = {}): UiServerOptions {
  return {
    serverName: "test-server",
    toolName: "test_tool",
    toolArgs: {},
    resource: uiResource(),
    manager: new McpServerManager(),
    consentManager: new ConsentManager(),
    ...overrides,
  };
}

export async function openUiServer(
  overrides: Partial<UiServerOptions> = {},
): Promise<UiServerHandle> {
  const handle = await startUiServer(uiServerOptions({ port: 0, ...overrides }));
  onTestFinished(() => closeUiServer(handle));
  return handle;
}

export async function connectUiPeer(
  wire = new UiBoundaryWire(),
): Promise<{ wire: UiBoundaryWire; manager: McpServerManager }> {
  const manager = await connectUiBoundaryWire(wire);
  onTestFinished(async () => {
    try {
      await manager.closeAll();
    } finally {
      await wire.close();
    }
  });
  return { wire, manager };
}

export function sessionUrl(handle: UiServerHandle, path: string): string {
  const url = new URL(path, handle.url);
  url.searchParams.set("session", handle.sessionToken);
  return url.href;
}

export async function postUi(
  handle: UiServerHandle,
  path: string,
  params: unknown = {},
): ReturnType<typeof request> {
  return request(new URL(path, handle.url).href, {
    method: "POST",
    body: { token: handle.sessionToken, params },
  });
}

export async function openUiEvents(
  handle: UiServerHandle,
  headers?: Record<string, string>,
): Promise<{
  events: Array<{ name: string; data: unknown; id?: string | undefined }>;
  close: () => void;
}> {
  const events: Array<{ name: string; data: unknown; id?: string | undefined }> = [];
  const { close } = await connectSSE(
    sessionUrl(handle, "/events"),
    (name, data, id) => events.push({ name, data, id }),
    headers,
  );
  onTestFinished(close);
  return { events, close };
}
