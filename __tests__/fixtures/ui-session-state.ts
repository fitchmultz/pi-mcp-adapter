import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { onTestFinished, vi, type Mock } from "vitest";
import type { ServerConnection } from "../../server-manager.ts";
import type { McpExtensionState } from "../../state.ts";
import type { UiSessionRequest } from "../../ui-session.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { proxyRuntimeState } from "./proxy-runtime.ts";

type TestExtensionHost = Awaited<ReturnType<typeof createTestExtensionContext>>;

export type UiSessionTestState = McpExtensionState & {
  openBrowser: Mock<NonNullable<McpExtensionState["openBrowser"]>>;
  sendMessage: Mock<NonNullable<McpExtensionState["sendMessage"]>>;
  ui: TestExtensionHost["context"]["ui"] & {
    notify: Mock<TestExtensionHost["context"]["ui"]["notify"]>;
    setStatus: Mock<TestExtensionHost["context"]["ui"]["setStatus"]>;
  };
};

export interface UiSessionFixture {
  state: UiSessionTestState;
  connection: ServerConnection;
  host: TestExtensionHost;
}

export const APP_REQUEST: UiSessionRequest = {
  serverName: "demo",
  toolName: "app",
  toolArgs: {},
  uiResourceUri: "ui://app",
};

export function textOf(result: Pick<AgentToolResult<unknown>, "content">): string {
  return result.content.map((entry) => (entry.type === "text" ? entry.text : "")).join("\n");
}

export async function makeState(): Promise<UiSessionFixture> {
  const host = await createTestExtensionContext();
  onTestFinished(async () => {
    await host.dispose();
  });
  const { state: native, connection } = await proxyRuntimeState({
    name: "app",
    description: "App",
    uiResourceUri: "ui://app",
    result: { isError: false, content: [{ type: "text", text: "tool output" }] },
    readResource: () => ({
      contents: [{ uri: "ui://app", text: "<main>App</main>", mimeType: "text/html" }],
    }),
  });
  native.consentManager.registerDecision("demo", true);
  const state: UiSessionTestState = Object.assign(native, {
    openBrowser: vi.fn<NonNullable<McpExtensionState["openBrowser"]>>(async () => {
      /* No external window in the isolated fixture. */
    }),
    sendMessage: vi.fn<NonNullable<McpExtensionState["sendMessage"]>>(),
    ui: {
      ...host.context.ui,
      notify: vi.fn<TestExtensionHost["context"]["ui"]["notify"]>(),
      setStatus: vi.fn<TestExtensionHost["context"]["ui"]["setStatus"]>(),
    },
  });
  onTestFinished(() => {
    state.uiServer?.close("test-cleanup");
  });
  return { state, connection, host };
}
