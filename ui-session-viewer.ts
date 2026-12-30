import { execFile } from "node:child_process";
import net from "node:net";
import type { McpConfig, McpUiViewer } from "./config-types.ts";
import type { McpExtensionState } from "./state.ts";
import type { UiServerHandle } from "./ui-server-contracts.ts";
import type { UiSessionRequest, UiSessionViewer } from "./ui-session-contracts.ts";
import { isGlimpseAvailable, openGlimpseWindow } from "./glimpse-ui.ts";
import { isAbortError } from "./runtime-owner.ts";
import { throwIfAborted } from "./abort.ts";
import { logger } from "./logger.ts";

/** Session-scoped Glimpse windows keyed by handle so concurrent sessions stay isolated. */
const sessionGlimpseWindows = new WeakMap<UiServerHandle, { close: () => void }>();

export function closeUiWindow(handle: UiServerHandle | null | undefined): void {
  if (!handle) {
    return;
  }
  const glimpseWindow = sessionGlimpseWindows.get(handle);
  if (glimpseWindow) {
    sessionGlimpseWindows.delete(handle);
    glimpseWindow.close();
  }
}

interface ViewerContext {
  state: McpExtensionState;
  request: UiSessionRequest;
  handle: UiServerHandle;
  signal: AbortSignal;
  isActive: () => boolean;
}

function resolveConfiguredViewer(
  config: McpConfig | undefined,
  serverName: string,
): McpUiViewer | undefined {
  if (!config) {
    return undefined;
  }
  return config.mcpServers[serverName]?.uiViewer ?? config.settings?.uiViewer;
}

function resolveViewerPreference(
  config: McpConfig | undefined,
  serverName: string,
): string | undefined {
  const envValue = process.env["MCP_UI_VIEWER"]?.trim().toLowerCase();
  if (envValue !== undefined && envValue !== "") {
    return envValue === "auto" ? undefined : envValue;
  }
  const configured = resolveConfiguredViewer(config, serverName);
  if (configured === undefined || configured === "auto") {
    return undefined;
  }
  return configured;
}

export function isUiViewerDisabled(
  state: Pick<McpExtensionState, "config" | "ui">,
  serverName: string,
): boolean {
  const preference = resolveViewerPreference(state.config, serverName);
  if (preference === "none" || preference === "off" || preference === "disabled") {
    return true;
  }
  // Headless runs default to autonomous data-only calls unless headed viewer is explicitly forced.
  return preference === undefined && state.ui === undefined;
}

export interface UiViewerOpenResult {
  viewer: UiSessionViewer;
  launchError?: string;
}

export async function openUiViewer(context: ViewerContext): Promise<UiViewerOpenResult> {
  const viewer = new UiViewer(context);
  return viewer.open();
}

/** Optional viewers do not own the HTTP session or the call's stream listener. */
class UiViewer {
  private readonly context: ViewerContext;
  private readonly remoteByEnv =
    Boolean(process.env["SSH_CONNECTION"]) || Boolean(process.env["SSH_TTY"]);
  private readonly preference: string | undefined;
  private readonly log: ReturnType<typeof logger.child>;

  constructor(context: ViewerContext) {
    this.context = context;
    this.preference = resolveViewerPreference(context.state.config, context.request.serverName);
    this.log = logger.child({
      component: "UiSession",
      server: context.request.serverName,
      tool: context.request.toolName,
    });
  }

  async open(): Promise<UiViewerOpenResult> {
    this.assertActive();
    const remoteLikely = this.remoteByEnv || (await hasActiveRemoteLogin());
    this.assertActive();
    const glimpseDetected =
      !this.remoteByEnv && this.preference === undefined && (await isGlimpseAvailable());
    this.assertActive();
    const useGlimpse = this.useGlimpse(glimpseDetected);
    if (useGlimpse) {
      return this.openLocalWindow(remoteLikely);
    }
    const launchError = await this.browserWithHint(remoteLikely);
    return {
      viewer: "browser",
      ...(launchError !== null ? { launchError } : {}),
    };
  }

  private useGlimpse(detected: boolean): boolean {
    const preference = this.preference;
    return (
      !this.remoteByEnv && (preference === "glimpse" || (preference !== "browser" && detected))
    );
  }

  private async openLocalWindow(remoteLikely: boolean): Promise<UiViewerOpenResult> {
    const { request, handle, isActive } = this.context;
    try {
      const viewerUrl = new URL(handle.url);
      viewerUrl.searchParams.set("viewer", "glimpse");
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{margin:0;padding:0;width:100vw;height:100vh;overflow:hidden}iframe{width:100%;height:100%;border:none}</style></head><body><iframe src="${viewerUrl.toString().replace(/&/g, "&amp;")}"></iframe></body></html>`;
      const glimpseWindow = await openGlimpseWindow(html, {
        title: `MCP · ${request.serverName} · ${request.toolName}`,
        width: 1000,
        height: 800,
        onClosed: () => {
          if (isActive()) {
            handle.close("glimpse-closed");
          }
        },
        onError: (error) => {
          this.log.debug("Glimpse window error", {
            error: error instanceof Error ? error.message : String(error),
          });
        },
      });
      if (!isActive() || this.context.signal.aborted || !this.context.state.owner.isActive()) {
        glimpseWindow.close();
        this.assertActive();
      }
      sessionGlimpseWindows.set(handle, glimpseWindow);
      if (remoteLikely) {
        await this.emitRemoteHint(null, true);
      }
      return { viewer: "glimpse" };
    } catch (error) {
      this.assertActive();
      this.log.debug("Glimpse unavailable, using browser", {
        error: error instanceof Error ? error.message : String(error),
      });
      const launchError = await this.browserWithHint(remoteLikely);
      return {
        viewer: "browser",
        ...(launchError !== null ? { launchError } : {}),
      };
    }
  }

  private async browserWithHint(remoteLikely: boolean): Promise<string | null> {
    const openError = await this.openBrowser();
    if (openError !== null || remoteLikely) {
      await this.emitRemoteHint(openError);
    }
    return openError;
  }

  private async openBrowser(): Promise<string | null> {
    const { state, handle, signal } = this.context;
    this.assertActive();
    try {
      await state.openBrowser(handle.url);
      throwIfAborted(signal);
      return null;
    } catch (error) {
      if (isAbortError(error, signal)) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.assertActive();
      state.ui?.notify(`MCP UI browser open failed: ${message}`, "warning");
      return message;
    }
  }

  private assertActive(): void {
    const { state, signal, isActive } = this.context;
    throwIfAborted(signal);
    state.owner.throwIfInactive();
    if (!isActive()) {
      throw new Error("MCP UI session was replaced before viewer registration");
    }
  }

  private async emitRemoteHint(openError: string | null, openedOnHost = false): Promise<void> {
    const { state, handle } = this.context;
    const moshi = await probeMoshiGateway();
    this.assertActive();
    const hint = remoteAccessHint({
      url: handle.url,
      port: handle.port,
      moshi,
      openError,
      openedOnHost,
    });
    if (!state.ui) {
      if (openError === null) {
        this.log.info(hint);
      } else {
        this.log.warn(hint);
      }
      return;
    }
    state.ui.notify(hint, openError === null ? "info" : "warning");
  }
}

function hasActiveRemoteLogin(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("who", { encoding: "utf8", timeout: 2000 }, (error, out) => {
      if (error) {
        resolve(false);
        return;
      }
      resolve(/\(.+\)\s*$/m.test(out));
    });
  });
}

function probeMoshiGateway(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: 24543 });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(300);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function remoteAccessHint(opts: {
  url: string;
  port: number;
  moshi: boolean;
  openError: string | null;
  openedOnHost?: boolean;
}): string {
  let introduction =
    "This looks like a remote session - if no MCP UI appeared, open it from your own device:";
  if (opts.openError !== null) {
    introduction = "Couldn't open MCP UI here. Open it from your own device:";
  } else if (opts.openedOnHost === true) {
    introduction =
      "MCP UI opened on this host. If you're controlling this session remotely, open it from your own device:";
  }
  const lines = [introduction, `  ${opts.url}`];
  if (opts.openError !== null) {
    lines.push(`Browser launch failed: ${opts.openError}`);
  }
  if (opts.moshi) {
    lines.push(
      "Moshi: tap the preview button in the terminal title bar and pick this MCP UI server.",
    );
  }
  lines.push(
    `SSH: run \`ssh -L ${opts.port}:127.0.0.1:${opts.port} <this-host>\` on your local machine, then open the URL above.`,
    "mosh can't forward ports - run that ssh command in a separate terminal.",
  );
  return lines.join("\n");
}
