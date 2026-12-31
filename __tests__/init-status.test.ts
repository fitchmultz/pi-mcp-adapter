import { expect, it, onTestFinished } from "vitest";
import { updateStatusBar } from "../init-status.ts";
import { clearAllCredentials } from "../mcp-auth.ts";
import type { McpSettings } from "../types.ts";
import { createActivationFixture } from "./fixtures/strict-activation-boundaries.ts";

type FooterCase = {
  label: string;
  settings?: Partial<McpSettings>;
  connection?: "connected" | "needs-auth";
  disabled?: boolean;
  themed?: boolean;
  footer?: string;
};

const cases: FooterCase[] = [
  {
    label: "enabled and idle",
    settings: { mcpFooterStatus: "full" },
    footer: "🔌 MCP: 1 server enabled",
  },
  {
    label: "authentication required",
    settings: { mcpFooterStatus: "full" },
    connection: "needs-auth",
    footer: "🔌 MCP: 1 server enabled",
  },
  {
    label: "connected with explicit icon",
    settings: { mcpFooterStatus: "full", showStatusIcon: true },
    connection: "connected",
    footer: "🔌 MCP: 1 server enabled (1 connected)",
  },
  {
    label: "themed without an icon",
    settings: { mcpFooterStatus: "full", showStatusIcon: false },
    connection: "connected",
    disabled: true,
    themed: true,
    footer: "styled:MCP: 1 server enabled (1 connected) (1 disabled)",
  },
  { label: "compact by default", connection: "connected", footer: "MCP 1/1" },
  { label: "disabled footer", settings: { mcpFooterStatus: "off" } },
];

it.each(cases)(
  "renders the Pi footer for $label",
  async ({ settings, connection, disabled, themed, footer }) => {
    const host = await createActivationFixture();
    onTestFinished(() => host.dispose());
    if (themed === true) {
      host.foreground.mockImplementation((_color, text) => `styled:${text}`);
    }
    const needsAuth = connection === "needs-auth";
    const wire = connection === undefined ? undefined : await host.wire({ oauth: needsAuth });
    if (needsAuth && wire !== undefined) {
      await clearAllCredentials({ serverName: wire.name, serverUrl: wire.url });
    }
    const name = wire?.name ?? "demo";
    const definition = wire?.definition ?? { command: "demo" };
    const state = host.state({
      ui: host.ui,
      config: {
        ...(settings === undefined ? {} : { settings }),
        mcpServers: {
          [name]: definition,
          ...(disabled === true ? { disabled: { command: "disabled", disabled: true } } : {}),
        },
      },
    });
    const live = wire === undefined ? undefined : await state.manager.connect(name, definition);
    expect(live?.status).toBe(connection);
    updateStatusBar(state);

    expect(host.ui.setStatus).toHaveBeenLastCalledWith("mcp", footer);
  },
);
