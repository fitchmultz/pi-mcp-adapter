import assert from "node:assert/strict";
import { afterEach, beforeEach, vi } from "vitest";
import type * as Init from "../init-catalog.ts";
import type * as HostCatalog from "../host-catalog.ts";
import type * as OAuth from "../mcp-oauth-runtime.ts";
import type * as Config from "../config.ts";
import type * as Cache from "../metadata-cache.ts";
import type * as Direct from "../direct-tools.ts";
import type * as Commands from "../commands.ts";
import type * as Proxy from "../proxy-modes.ts";
import type * as Utils from "../utils.ts";
import { createTestState } from "./test-state.ts";
import { createLifecycleHost } from "./fixtures/extension-lifecycle.ts";

// These fixtures supply a live initialization promise regardless of configured lifecycle.
vi.mock("../host-catalog.ts", async (original) => {
  const catalog = await original<typeof HostCatalog>();
  return {
    ...catalog,
    startupMode: (...args: Parameters<typeof HostCatalog.startupMode>) => ({
      ...catalog.startupMode(...args),
      deferred: false,
    }),
  };
});
const mocks = vi.hoisted(() => ({
  initializeMcp: vi.fn<typeof Init.initializeMcp>(),
  updateStatusBar: vi.fn<typeof Init.updateStatusBar>(),
  flushMetadataCache: vi.fn<typeof Init.flushMetadataCache>(),
  notifyToolMetadataUpdated: vi.fn<typeof Init.notifyToolMetadataUpdated>(),
  createOAuthRuntime: vi.fn<typeof OAuth.createOAuthRuntime>(),
  shutdownOAuth: vi.fn<typeof OAuth.shutdownOAuth>(),
  loadMcpConfig: vi.fn<typeof Config.loadMcpConfig>(),
  cloneMcpConfig: vi.fn<typeof Config.cloneMcpConfig>(),
  isPathInsideProject: vi.fn<typeof Config.isPathInsideProject>(),
  getMetadataCachePath: vi.fn<typeof Cache.getMetadataCachePath>(),
  loadMetadataCache: vi.fn<typeof Cache.loadMetadataCache>(),
  buildProxyDescription: vi.fn<typeof Direct.buildProxyDescription>(),
  createDirectToolExecutor: vi.fn<typeof Direct.createDirectToolExecutor>(),
  getMissingConfiguredDirectToolServers:
    vi.fn<typeof Direct.getMissingConfiguredDirectToolServers>(),
  showStatus: vi.fn<typeof Commands.showStatus>(),
  showTools: vi.fn<typeof Commands.showTools>(),
  showPrompts: vi.fn<typeof Commands.showPrompts>(),
  reconnectServer: vi.fn<typeof Commands.reconnectServer>(),
  reconnectServers: vi.fn<typeof Commands.reconnectServers>(),
  authenticateServer: vi.fn<typeof Commands.authenticateServer>(),
  logoutServer: vi.fn<typeof Commands.logoutServer>(),
  openMcpAuthPanel: vi.fn<typeof Commands.openMcpAuthPanel>(),
  openMcpPanel: vi.fn<typeof Commands.openMcpPanel>(),
  openMcpSetup: vi.fn<typeof Commands.openMcpSetup>(),
  writeProjectServerDisabledOverride: vi.fn<typeof Config.writeProjectServerDisabledOverride>(),
  executeAuthComplete: vi.fn<typeof Proxy.executeAuthComplete>(),
  executeAuthStart: vi.fn<typeof Proxy.executeAuthStart>(),
  executeCall: vi.fn<typeof Proxy.executeCall>(),
  executeConnect: vi.fn<typeof Proxy.executeConnect>(),
  executeDescribe: vi.fn<typeof Proxy.executeDescribe>(),
  executeList: vi.fn<typeof Proxy.executeList>(),
  executeSearch: vi.fn<typeof Proxy.executeSearch>(),
  executeStatus: vi.fn<typeof Proxy.executeStatus>(),
  normalizeDirectToolInputSchema: vi.fn<typeof Utils.normalizeDirectToolInputSchema>(),
  truncateAtWord: vi.fn<typeof Utils.truncateAtWord>(),
}));

vi.mock("../init-catalog.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Init>()),
  initializeMcp: mocks.initializeMcp,
  updateStatusBar: mocks.updateStatusBar,
  flushMetadataCache: mocks.flushMetadataCache,
  notifyToolMetadataUpdated: mocks.notifyToolMetadataUpdated,
}));

vi.mock("../mcp-oauth-runtime.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof OAuth>()),
  createOAuthRuntime: mocks.createOAuthRuntime,
  shutdownOAuth: mocks.shutdownOAuth,
}));

vi.mock("../config.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Config>()),
  loadMcpConfig: mocks.loadMcpConfig,
  cloneMcpConfig: mocks.cloneMcpConfig,
  isPathInsideProject: mocks.isPathInsideProject,
  writeProjectServerDisabledOverride: mocks.writeProjectServerDisabledOverride,
}));

vi.mock("../metadata-cache.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Cache>()),
  getMetadataCachePath: mocks.getMetadataCachePath,
  loadMetadataCache: mocks.loadMetadataCache,
}));

vi.mock("../direct-tools.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Direct>()),
  buildProxyDescription: mocks.buildProxyDescription,
  createDirectToolExecutor: mocks.createDirectToolExecutor,
  getMissingConfiguredDirectToolServers: mocks.getMissingConfiguredDirectToolServers,
}));

vi.mock("../commands.ts", () => ({
  showStatus: mocks.showStatus,
  showTools: mocks.showTools,
  showPrompts: mocks.showPrompts,
  reconnectServer: mocks.reconnectServer,
  reconnectServers: mocks.reconnectServers,
  authenticateServer: mocks.authenticateServer,
  logoutServer: mocks.logoutServer,
  openMcpAuthPanel: mocks.openMcpAuthPanel,
  openMcpPanel: mocks.openMcpPanel,
  openMcpSetup: mocks.openMcpSetup,
}));

vi.mock("../proxy-call.ts", () => ({ executeCall: mocks.executeCall }));

vi.mock("../proxy-modes.ts", () => ({
  executeAuthComplete: mocks.executeAuthComplete,
  executeAuthStart: mocks.executeAuthStart,
  executeConnect: mocks.executeConnect,
  executeDescribe: mocks.executeDescribe,
  executeList: mocks.executeList,
  executeSearch: mocks.executeSearch,
  executeStatus: mocks.executeStatus,
}));

vi.mock("../utils.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Utils>()),
  formatTerminalError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  normalizeDirectToolInputSchema: mocks.normalizeDirectToolInputSchema,
  sanitizeTerminalText: (text: string) => text,
  truncateAtWord: mocks.truncateAtWord,
}));

export { mocks };

export function createState(): ReturnType<typeof createTestState> {
  const state = createTestState();
  state.owner.addCleanup(() => state.lifecycle.gracefulShutdown());
  return state;
}

const hosts: Awaited<ReturnType<typeof createLifecycleHost>>[] = [];
export async function createPi(): ReturnType<typeof createLifecycleHost> {
  const host = await createLifecycleHost();
  hosts.push(host);
  return host;
}

export function useIndexLifecycleFixture(): void {
  const originalDirectTools = process.env["MCP_DIRECT_TOOLS"];

  beforeEach(async () => {
    delete process.env["MCP_DIRECT_TOOLS"];
    vi.resetModules();
    vi.doUnmock("typebox");
    for (const value of Object.values(mocks)) {
      value.mockReset();
    }

    const oauth = await vi.importActual<typeof OAuth>("../mcp-oauth-runtime.ts");
    const direct = await vi.importActual<typeof Direct>("../direct-tools.ts");
    const utils = await vi.importActual<typeof Utils>("../utils.ts");
    mocks.createOAuthRuntime.mockImplementation(oauth.createOAuthRuntime);
    mocks.shutdownOAuth.mockResolvedValue();
    mocks.loadMcpConfig.mockReturnValue({ mcpServers: {} });
    mocks.cloneMcpConfig.mockImplementation((config) => structuredClone(config));
    mocks.isPathInsideProject.mockReturnValue(false);
    mocks.getMetadataCachePath.mockReturnValue("/global/mcp-cache.json");
    mocks.loadMetadataCache.mockReturnValue(null);
    mocks.openMcpPanel.mockResolvedValue({ configChanged: false });
    mocks.openMcpSetup.mockResolvedValue({ configChanged: false });
    mocks.buildProxyDescription.mockReturnValue("MCP gateway");
    mocks.createDirectToolExecutor.mockImplementation(direct.createDirectToolExecutor);
    mocks.getMissingConfiguredDirectToolServers.mockReturnValue([]);
    mocks.normalizeDirectToolInputSchema.mockImplementation(utils.normalizeDirectToolInputSchema);
    mocks.truncateAtWord.mockImplementation((text) => text);
    mocks.writeProjectServerDisabledOverride.mockReturnValue({
      path: "/tmp/project/.pi/fitch-mcp-adapter/mcp.json",
      changed: true,
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const host of hosts.splice(0)) {
      await host.dispose();
      assert.deepEqual(host.errors, []);
    }
    if (originalDirectTools === undefined) {
      delete process.env["MCP_DIRECT_TOOLS"];
    } else {
      process.env["MCP_DIRECT_TOOLS"] = originalDirectTools;
    }
  });
}
