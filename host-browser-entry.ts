import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { getUiStreamHostContext } from "./ui-stream-types.ts";
import { readHostConfiguration, readHostContext } from "./host-browser-contracts.ts";
import { HostBrowserView } from "./host-browser-view.ts";
import { HostBrowserProxy } from "./host-browser-proxy.ts";
import { HostBrowserActions } from "./host-browser-actions.ts";
import { HostBrowserSession } from "./host-browser-session.ts";

const config = readHostConfiguration();
const view = new HostBrowserView(config);
const configuredHostContext = readHostContext(config.hostContext);
const browserPlatform = (): "mobile" | "desktop" =>
  /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ? "mobile" : "desktop";
const hostContext =
  configuredHostContext.platform === undefined
    ? { ...configuredHostContext, platform: browserPlatform() }
    : configuredHostContext;
const streamMode = getUiStreamHostContext(hostContext)?.mode ?? "eager";
const bridge = new AppBridge(
  null,
  { name: "pi", version: "1.0.0" },
  { serverTools: {}, openLinks: {}, logging: {}, updateModelContext: {}, message: {} },
  { hostContext },
);
const proxy = new HostBrowserProxy(config.sessionToken);
const actions = new HostBrowserActions(bridge, proxy, view, config);
actions.listen();
bridge.addEventListener("sizechange", (size) => view.resize(size));

async function reportHostError(message: string): Promise<void> {
  view.showError(message);
  await proxy.advisory("/proxy/ui/error", { message });
}

// Connect before loading the app so its native initialize request cannot race us.
try {
  if (!view.iframe.contentWindow) {
    throw new Error("App iframe has no window");
  }
  await bridge.connect(
    new PostMessageTransport(view.iframe.contentWindow, view.iframe.contentWindow),
  );
} catch (error) {
  console.error("[host] Bridge connection failed:", error);
  await reportHostError("Failed to initialize AppBridge: " + String(error));
}
const session = new HostBrowserSession(bridge, proxy, view, {
  sessionToken: config.sessionToken,
  initialToolArgs: streamMode === "stream-first" ? undefined : config.toolArgs,
  initialToolInputEventId: streamMode === "stream-first" ? undefined : config.toolInputEventId,
});
session.listen();
try {
  await view.load(config.uiResourceToken);
} catch (error) {
  console.error("[host] App iframe load failed:", error);
  await reportHostError("Failed to load MCP app iframe: " + String(error));
}
