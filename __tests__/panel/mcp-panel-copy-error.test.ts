import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpPanel } from "../../mcp-panel.ts";
import { createPanelCallbacks, createServerCacheEntry, noop, stripSgr } from "./helpers.ts";

const mocks = vi.hoisted(() => ({
  copyToClipboard: vi.fn<(text: string) => Promise<void>>().mockResolvedValue(),
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({ copyToClipboard: mocks.copyToClipboard }));

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

describe("mcp-panel failure copy", () => {
  afterEach(() => vi.clearAllMocks());

  it("copies a sanitized selected failure reason and shows a notice", async () => {
    const config = { mcpServers: { demo: { command: "node", args: ["server.js"] } } };
    const panel = createMcpPanel({
      config,
      cache: { version: 1, servers: { demo: createServerCacheEntry(config.mcpServers.demo) } },
      provenance: new Map(),
      callbacks: createPanelCallbacks({
        getConnectionStatus: () => "failed",
        getFailureMessage: () =>
          "connection failed\n\x1b]8;;https://secret.invalid\x07details\x1b]8;;\x07",
      }),
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      panel.handleInput("\x19");
      await flush();

      expect(mocks.copyToClipboard).toHaveBeenCalledWith("connection failed details");
      const output = stripSgr(panel.render(80).join("\n"));
      expect(output).toContain("Copied error");
      expect(output).not.toContain("https://secret.invalid");
    } finally {
      panel.dispose();
    }
  });

  it("does nothing when the selected server has no failure reason", async () => {
    const panel = createMcpPanel({
      config: { mcpServers: { demo: { command: "node" } } },
      cache: null,
      provenance: new Map(),
      callbacks: createPanelCallbacks({ getFailureMessage: () => null }),
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      panel.handleInput("\x19");
      await flush();
      expect(mocks.copyToClipboard).not.toHaveBeenCalled();
    } finally {
      panel.dispose();
    }
  });

  it.each(["before clipboard write", "while clipboard write is pending"])(
    "does not publish a copy result if disposed %s",
    async (when) => {
      const started = Promise.withResolvers<undefined>();
      const clipboard = Promise.withResolvers<undefined>();
      mocks.copyToClipboard.mockImplementationOnce(() => {
        started.resolve(undefined);
        return clipboard.promise;
      });
      const requestRender = vi.fn<() => void>();
      const panel = createMcpPanel({
        config: { mcpServers: { demo: { command: "node" } } },
        cache: null,
        provenance: new Map(),
        callbacks: createPanelCallbacks({
          reconnect: async () => false,
          getConnectionStatus: () => "failed",
          getFailureMessage: () => "server exited",
        }),
        tui: { requestRender },
        done: noop,
      });
      try {
        panel.handleInput("\x19");
        const copyStarted = when === "while clipboard write is pending";
        if (copyStarted) {
          await started.promise;
        }
        panel.dispose();
        const disposedRows = panel.render(80);
        requestRender.mockClear();
        clipboard.resolve(undefined);
        await vi.dynamicImportSettled();
        expect(mocks.copyToClipboard).toHaveBeenCalledTimes(copyStarted ? 1 : 0);
        expect(requestRender).not.toHaveBeenCalled();
        expect(panel.render(80)).toEqual(disposedRows);
      } finally {
        panel.dispose();
        mocks.copyToClipboard.mockReset().mockResolvedValue();
      }
    },
  );

  it.each([
    {
      label: "falls back to caught error when callback returns null",
      callbackMessage: null,
      errorMessage: "fresh reconnect socket reset",
      expected: "fresh reconnect socket reset",
    },
    {
      label: "prefers callback failure message over generic caught error",
      callbackMessage: "TLS certificate expired",
      errorMessage: "generic error",
      expected: "TLS certificate expired",
    },
  ])(
    "updates failureMessage on reconnect rejection ($label)",
    async ({ callbackMessage, errorMessage, expected }) => {
      const panel = createMcpPanel({
        config: { mcpServers: { demo: { command: "node" } } },
        cache: null,
        provenance: new Map(),
        callbacks: createPanelCallbacks({
          reconnect: async () => {
            throw new Error(errorMessage);
          },
          getConnectionStatus: () => "failed",
          getFailureMessage: () => callbackMessage,
        }),
        tui: { requestRender: noop },
        done: noop,
      });
      try {
        panel.handleInput("\x12");
        await flush();
        panel.handleInput("\x19");
        await flush();
        expect(mocks.copyToClipboard).toHaveBeenCalledWith(expected);
      } finally {
        panel.dispose();
      }
    },
  );
});
