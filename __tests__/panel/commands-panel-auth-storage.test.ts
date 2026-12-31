import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { openMcpAuthPanel, openMcpPanel } from "../../commands.ts";
import { getAuthEntryAccount } from "../../credential-payloads.ts";
import { getAuthSecretStore } from "../../keyring-store.ts";
import { createPanelHost } from "../fixtures/panel-host.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { createTestState } from "../test-state.ts";
import { stripSgr } from "./helpers.ts";

beforeAll(() => initTheme());
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  const store = await getAuthSecretStore("fitch-mcp-adapter.oauth");
  await store.remove(
    getAuthEntryAccount({ serverName: "oauth", serverUrl: "https://example.test/mcp" }),
  );
});

function createState() {
  return createTestState({
    programmaticConfig: false,
    config: { mcpServers: { oauth: { url: "https://example.test/mcp", auth: "oauth" } } },
  });
}

const panels = [
  ["/mcp", openMcpPanel],
  ["/mcp-auth", ({ state, ctx }) => openMcpAuthPanel(state, ctx)],
] satisfies [string, typeof openMcpPanel][];

describe("MCP panels with unreadable OAuth credentials", () => {
  it.each(panels)(
    "does not inspect browser credentials for CAA status in %s",
    async (_command, openPanel) => {
      vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "unavailable");
      const state = createState();
      const oauth = requireValue(state.config.mcpServers["oauth"]);
      oauth.oauth = {
        crossAppAccess: { idpUrl: "https://idp.example", clientId: "idp", idToken: "!exit 99" },
      };
      const host = await createPanelHost();
      try {
        const opening = openPanel({ state, pi: host.api, ctx: { ...host.context, cwd: "/tmp" } });
        await expect.poll(host.component).toBeDefined();
        const rendered = stripSgr(requireValue(host.component()).render(100).join("\n"));
        host.input("\x03");
        await expect(opening).resolves.toEqual({ configChanged: false });
        expect(rendered).not.toContain("needs auth");
        expect(rendered).not.toContain("OAuth credential store unavailable");
        expect(rendered).not.toContain("failed");
      } finally {
        await state.owner.stop();
        await host.dispose();
      }
    },
  );

  it.each(
    [
      { store: "unavailable", message: "OAuth credential store unavailable" },
      { store: "memory", message: "Invalid OAuth credential record" },
    ].flatMap(({ store, message }) =>
      panels.map(([command, openPanel]) => ({ store, message, command, openPanel })),
    ),
  )(
    "opens $command without throwing and presents $message",
    async ({ store, message, openPanel }) => {
      vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", store);
      if (store === "memory") {
        const account = getAuthEntryAccount({
          serverName: "oauth",
          serverUrl: "https://example.test/mcp",
        });
        const credentials = await getAuthSecretStore("fitch-mcp-adapter.oauth");
        await credentials.write(
          account,
          JSON.stringify({
            serverUrl: "https://example.test/mcp",
            tokens: { accessToken: 17 },
          }),
        );
      }
      const state = createState();
      const host = await createPanelHost();
      try {
        const opening = openPanel({
          state,
          pi: host.api,
          ctx: { ...host.context, cwd: "/tmp" },
        });
        await expect.poll(host.component).toBeDefined();
        const rendered = stripSgr(requireValue(host.component()).render(100).join("\n"));
        host.input("\x03");
        await expect(opening).resolves.toEqual({ configChanged: false });
        expect(rendered).toContain("failed");
        expect(rendered).not.toContain("needs auth");
        expect(rendered).toContain(message);
      } finally {
        await state.owner.stop();
        await host.dispose();
      }
    },
  );
});
