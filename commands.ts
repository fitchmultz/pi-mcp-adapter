import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { nativePiConfigOptions } from "./host-contract.ts";
import type { McpExtensionState } from "./state.ts";
import {
  isServerDisabled,
  type McpConfig,
  type McpPanelResult,
  type ImportKind,
  type ServerProvenance,
} from "./types.ts";
import {
  ensureCompatibilityImports,
  getMcpDiscoverySummary,
  getProjectConfigPath,
  inspectMcpConfigSnapshot,
  type KnownServerPreset,
  type LoadMcpConfigOptions,
  getServerProvenance,
  previewCompatibilityImports,
  previewSharedServerEntry,
  previewStarterProjectConfig,
  writeDirectToolsConfig,
  writeSharedServerEntry,
  writeStarterProjectConfig,
} from "./config.ts";
import type { MetadataCache } from "./metadata-cache.ts";
import { loadLiveMetadataCache } from "./init-metadata.ts";
import {
  loadOnboardingState,
  markSetupCompleted as persistSetupCompleted,
  markSharedConfigHintShown,
} from "./onboarding-state.ts";
import { openPath } from "./host-open.ts";
import { supportsOAuth } from "./utils.ts";
import type { SetupPanelCallbacks } from "./mcp-setup-contract.ts";
import {
  buildPanelNotices,
  sanitizeCommandText,
  showStatus,
  withFallbackServerProvenance,
} from "./mcp-inspection-commands.ts";
import { authEligibility } from "./mcp-auth-commands.ts";
import { logger } from "./logger.ts";
export { showStatus, showPrompts, showTools } from "./mcp-inspection-commands.ts";
export { reconnectServer, reconnectServers } from "./mcp-connection-commands.ts";
export { authenticateServer, logoutServer } from "./mcp-auth-commands.ts";

export interface PanelFlowResult {
  configChanged: boolean;
}

async function loadPanel() {
  const [{ createMcpPanel }, { buildMcpPanelCallbacks }] = await Promise.all([
    import("./mcp-panel.ts"),
    import("./mcp-panel-callbacks.ts"),
  ]);
  return { createMcpPanel, buildMcpPanelCallbacks };
}

function buildSetupCallbacks(input: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  configOverridePath: string | undefined;
  onConfigChanged: () => void;
  trackWrite: <T>(write: () => Promise<T>) => Promise<T>;
}): SetupPanelCallbacks {
  const { pi, ctx, configOverridePath, onConfigChanged, trackWrite } = input;
  const discoveryOptions = nativePiConfigOptions(pi);
  const getRepoPrompt = () =>
    getMcpDiscoverySummary(configOverridePath, ctx.cwd, discoveryOptions).repoPrompt;
  return {
    previewImports: (imports: ImportKind[]) =>
      previewCompatibilityImports(imports, configOverridePath, ctx.cwd),
    previewStarterProject: () => previewStarterProjectConfig(ctx.cwd),
    previewRepoPrompt: () => {
      const repoPrompt = getRepoPrompt();
      if (
        !repoPrompt.entry ||
        repoPrompt.targetPath === undefined ||
        repoPrompt.targetPath.length === 0 ||
        repoPrompt.serverName === undefined ||
        repoPrompt.serverName.length === 0
      ) {
        return null;
      }
      return previewSharedServerEntry(
        repoPrompt.targetPath,
        repoPrompt.serverName,
        repoPrompt.entry,
      );
    },
    previewKnownServer: (preset: KnownServerPreset) =>
      previewSharedServerEntry(getProjectConfigPath(ctx.cwd), preset.id, preset.entry),
    adoptImports: (imports: ImportKind[]) =>
      trackWrite(async () => {
        const result = ensureCompatibilityImports(imports, configOverridePath, ctx.cwd);
        if (result.added.length > 0) {
          onConfigChanged();
        }
        return result;
      }),
    scaffoldProjectConfig: () =>
      trackWrite(async () => {
        const path = writeStarterProjectConfig(ctx.cwd);
        onConfigChanged();
        return { path };
      }),
    addRepoPrompt: () =>
      trackWrite(async () => {
        const repoPrompt = getRepoPrompt();
        if (
          !repoPrompt.entry ||
          repoPrompt.targetPath === undefined ||
          repoPrompt.targetPath.length === 0 ||
          repoPrompt.serverName === undefined ||
          repoPrompt.serverName.length === 0
        ) {
          throw new Error("RepoPrompt is not available to add from this setup screen.");
        }
        const path = writeSharedServerEntry(
          repoPrompt.targetPath,
          repoPrompt.serverName,
          repoPrompt.entry,
        );
        onConfigChanged();
        return { path, serverName: repoPrompt.serverName };
      }),
    addKnownServer: (preset: KnownServerPreset) =>
      trackWrite(async () => {
        const path = writeSharedServerEntry(getProjectConfigPath(ctx.cwd), preset.id, preset.entry);
        onConfigChanged();
        return { path, serverName: preset.name };
      }),
    openPath: async (targetPath: string) => {
      await openPath(pi, targetPath);
    },
    markSetupCompleted: persistSetupCompleted,
    refreshDiscovery: () =>
      inspectMcpConfigSnapshot(configOverridePath, ctx.cwd, {
        ...discoveryOptions,
        includeProject: ctx.isProjectTrusted(),
      }).discoverySummary,
  };
}

export async function openMcpSetup(input: {
  state: McpExtensionState;
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  configOverridePath?: string | undefined;
}): Promise<PanelFlowResult> {
  const { state, pi, ctx, configOverridePath } = input;
  if (!ctx.hasUI) {
    return { configChanged: false };
  }
  if (!ctx.isProjectTrusted()) {
    ctx.ui.notify("Project MCP setup is unavailable until this project is trusted.", "warning");
    return { configChanged: false };
  }
  if (ctx.mode !== "tui") {
    ctx.ui.notify("MCP setup is available in TUI mode only.", "info");
    return { configChanged: false };
  }
  if (state.programmaticConfig === true) {
    ctx.ui.notify(
      "MCP setup is unavailable when config is supplied by createMcpAdapter().",
      "info",
    );
    return { configChanged: false };
  }

  const discoveryOptions = nativePiConfigOptions(pi);
  const snapshot = inspectMcpConfigSnapshot(configOverridePath, ctx.cwd, {
    ...discoveryOptions,
    includeProject: ctx.isProjectTrusted(),
  });
  const discovery = snapshot.discoverySummary;
  const configErrors = state.configErrors ?? snapshot.errors;
  const onboardingState = loadOnboardingState();
  let configChanged = false;
  const pendingWrites = new Set<Promise<unknown>>();
  const trackWrite = <T>(write: () => Promise<T>): Promise<T> => {
    const pending = write();
    pendingWrites.add(pending);
    return pending.finally(() => {
      pendingWrites.delete(pending);
    });
  };

  const callbacks = buildSetupCallbacks({
    pi,
    ctx,
    configOverridePath,
    onConfigChanged: () => {
      configChanged = true;
    },
    trackWrite,
  });

  const { createMcpSetupPanel } = await import("./mcp-setup-panel.ts");
  if (!state.owner.isActive()) {
    return { configChanged: false };
  }
  return ctx.ui.custom<PanelFlowResult>(
    (tui, theme, keybindings, done) => {
      let finished = false;
      const finish = (): void => {
        if (finished) {
          return;
        }
        finished = true;
        done({ configChanged });
      };
      return createMcpSetupPanel({
        discovery,
        callbacks,
        options: {
          onboardingState,
          keybindings,
          theme,
          configErrors,
        },
        tui,
        done: () => {
          if (pendingWrites.size === 0) {
            finish();
            return;
          }
          (async () => {
            try {
              while (pendingWrites.size > 0) {
                await Promise.allSettled(pendingWrites);
              }
            } finally {
              finish();
            }
          })().catch((error: unknown) => {
            logger.error("MCP setup completion failed", undefined, { error });
          });
        },
      });
    },
    { overlay: true, overlayOptions: { anchor: "center", width: 92 } },
  );
}

/** Returns whether saved changes need a reload instead of an in-session refresh. */
async function savePanelDirectTools(input: {
  changes: McpPanelResult["changes"];
  provenance: Map<string, ServerProvenance>;
  ui: Pick<ExtensionContext["ui"], "notify">;
  refresh: ((changes: McpPanelResult["changes"]) => void | Promise<void>) | undefined;
}): Promise<boolean> {
  const { changes, provenance, ui, refresh } = input;
  const saved = new Set<string>();
  try {
    writeDirectToolsConfig(changes, provenance, (serverNames) => {
      for (const name of serverNames) {
        saved.add(name);
      }
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const persisted = saved.size > 0;
    const outcome = persisted
      ? "Some direct tools were saved, but remaining changes failed"
      : "Failed to save direct tools";
    ui.notify(`${outcome}: ${message}`, "error");
    return persisted;
  }
  try {
    await refresh?.(changes);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ui.notify(`Direct tools updated, but live refresh failed: ${message}`, "error");
    return true;
  }
  ui.notify("Direct tools updated for this session.", "info");
  return false;
}

async function launchMcpPanelOverlay(input: {
  ctx: ExtensionContext;
  config: McpConfig;
  cache: MetadataCache | null;
  provenance: Map<string, ServerProvenance>;
  noticeLines: string[];
  state: McpExtensionState;
  onDirectToolsConfigChanged?:
    | ((changes: Map<string, true | string[] | false>) => void | Promise<void>)
    | undefined;
}): Promise<boolean> {
  const { ctx, config, cache, provenance, noticeLines, state, onDirectToolsConfigChanged } = input;
  const { createMcpPanel, buildMcpPanelCallbacks } = await loadPanel();
  const callbacks = await buildMcpPanelCallbacks(state, config, ctx);
  if (!state.owner.isActive()) {
    return false;
  }
  let configChanged = false;
  await ctx.ui.custom<McpPanelResult>(
    (tui, theme, keybindings, done) =>
      createMcpPanel({
        config,
        cache,
        provenance,
        callbacks,
        tui,
        done: (result: McpPanelResult) => {
          (async () => {
            try {
              if (!result.cancelled && result.changes.size > 0) {
                configChanged = await savePanelDirectTools({
                  changes: result.changes,
                  provenance,
                  ui: ctx.ui,
                  refresh: onDirectToolsConfigChanged,
                });
              }
            } finally {
              done(result);
            }
          })().catch((error: unknown) => {
            logger.error("MCP panel completion failed", undefined, { error });
          });
        },
        options: { noticeLines, keybindings, theme },
      }),
    { overlay: true, overlayOptions: { anchor: "center", width: 82 } },
  );
  return configChanged;
}

export async function openMcpPanel(input: {
  state: McpExtensionState;
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  configOverridePath?: string | undefined;
  onDirectToolsConfigChanged?:
    | ((changes: Map<string, true | string[] | false>) => void | Promise<void>)
    | undefined;
}): Promise<PanelFlowResult> {
  const { state, pi, ctx, configOverridePath, onDirectToolsConfigChanged } = input;
  if (!ctx.hasUI) {
    return { configChanged: false };
  }
  if (!ctx.isProjectTrusted() || ctx.mode !== "tui") {
    await showStatus(state, ctx);
    return { configChanged: false };
  }
  if (state.programmaticConfig === true) {
    ctx.ui.notify(
      "MCP status is shown from the in-memory SDK config; configuration discovery is unavailable.",
      "info",
    );
    await showStatus(state, ctx);
    return { configChanged: false };
  }
  if (Object.keys(state.config.mcpServers).length === 0) {
    return openMcpSetup({ state, pi, ctx, configOverridePath });
  }

  const config = state.config;
  const cache = loadLiveMetadataCache(state);
  const discoveryOptions = nativePiConfigOptions(pi);
  const snapshot = inspectMcpConfigSnapshot(configOverridePath, ctx.cwd, {
    ...discoveryOptions,
    includeProject: ctx.isProjectTrusted(),
  });
  const provenance = withFallbackServerProvenance(
    config,
    snapshot.provenance,
    configOverridePath,
    ctx.cwd,
  );
  const { noticeLines, sharedConfigHintShown } = buildPanelNotices(
    configOverridePath,
    ctx.cwd,
    discoveryOptions,
    {
      discoverySummary: snapshot.discoverySummary,
      errors: state.configErrors ?? snapshot.errors,
      blockedServers: snapshot.blockedServers,
    },
  );
  const configChanged = await launchMcpPanelOverlay({
    ctx,
    config,
    cache,
    provenance,
    noticeLines,
    state,
    onDirectToolsConfigChanged,
  });
  if (sharedConfigHintShown && state.owner.isActive()) {
    markSharedConfigHintShown();
  }
  return { configChanged };
}

export async function openMcpAuthPanel(
  state: McpExtensionState,
  ctx: ExtensionContext,
  configOverridePath?: string,
  discoveryOptions?: Pick<LoadMcpConfigOptions, "includeNativePi" | "includeNativePiProject">,
): Promise<PanelFlowResult> {
  if (!ctx.hasUI) {
    return { configChanged: false };
  }
  if (!ctx.isProjectTrusted()) {
    ctx.ui.notify(
      "Project MCP servers cannot be authenticated until this project is trusted. Use /mcp-auth <server> for a loaded global server, or trust this project first.",
      "info",
    );
    return { configChanged: false };
  }
  if (ctx.mode !== "tui") {
    ctx.ui.notify("Use /mcp-auth <server> to authenticate outside TUI mode.", "info");
    return { configChanged: false };
  }
  if (state.programmaticConfig === true) {
    ctx.ui.notify(
      "Use /mcp-auth <server> to authenticate a server from the in-memory SDK config.",
      "info",
    );
    return { configChanged: false };
  }

  const config = state.config;
  const serverEntries = Object.entries(config.mcpServers);
  const oauthServers = serverEntries.filter(
    ([, definition]) => authEligibility(definition) === "eligible",
  );
  if (oauthServers.length === 0) {
    const disabledOAuthServers = serverEntries
      .filter(([, definition]) => isServerDisabled(definition) && supportsOAuth(definition))
      .map(([serverName]) => sanitizeCommandText(serverName));
    if (disabledOAuthServers.length > 0) {
      const enableCommands = disabledOAuthServers
        .map((serverName) => `/mcp enable ${serverName}`)
        .join(", ");
      ctx.ui.notify(
        `OAuth-capable MCP servers are disabled: ${disabledOAuthServers.join(", ")}. Run ${enableCommands} before authenticating.`,
        "warning",
      );
    } else {
      ctx.ui.notify("No OAuth-capable MCP servers are configured.", "warning");
    }
    return { configChanged: false };
  }

  const cache = loadLiveMetadataCache(state);
  const configPath = configOverridePath;
  const provenanceMap = withFallbackServerProvenance(
    config,
    getServerProvenance(configPath, ctx.cwd, discoveryOptions),
    configPath,
    ctx.cwd,
  );
  const { createMcpPanel, buildMcpPanelCallbacks } = await loadPanel();
  const callbacks = await buildMcpPanelCallbacks(state, config, ctx);
  if (!state.owner.isActive()) {
    return { configChanged: false };
  }

  return ctx.ui.custom<PanelFlowResult>(
    (tui, theme, keybindings, done) =>
      createMcpPanel({
        config,
        cache,
        provenance: provenanceMap,
        callbacks,
        tui,
        done: () => done({ configChanged: false }),
        options: {
          authOnly: true,
          keybindings,
          theme,
          noticeLines: ["Select an OAuth MCP server and press Enter or ctrl+a to authenticate."],
        },
      }),
    { overlay: true, overlayOptions: { anchor: "center", width: 82 } },
  );
}
