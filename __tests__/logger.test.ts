import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  logger,
  type UiNotify,
  writeTerminalError,
  writeTerminalLog,
  writeTerminalWarn,
} from "../logger.ts";

function attachHost(ui: Parameters<typeof logger.setUiHost>[1]): () => void {
  const owner = {};
  const detach = () => logger.setUiHost(owner, null);
  logger.setUiHost(owner, ui);
  onTestFinished(detach);
  return detach;
}

describe("Logger", () => {
  beforeEach(() => {
    vi.stubEnv("MCP_UI_DEBUG", undefined);
    const ignoreOutput = (): void => {
      // Suppress test diagnostics while observing terminal output.
    };
    for (const method of ["debug", "log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation(ignoreOutput);
    }
  });

  afterEach(() => {
    logger.setLevel("info");
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    {
      level: "debug",
      debug: [["[MCP-UI:DEBUG] debug message"]],
      info: [["[MCP-UI] info message"]],
    },
    { level: "warn", debug: [], info: [] },
  ] as const)("filters terminal diagnostics at $level level", ({ level, debug, info }) => {
    logger.setLevel(level);
    const error = new Error("test error");
    logger.debug("debug message");
    logger.info("info message");
    logger.warn("warning");
    logger.child({ server: "demo" }).child({ session: "test" }).error("failed", error, {
      tool: "lookup",
    });

    expect(vi.mocked(console.debug).mock.calls).toEqual(debug);
    expect(vi.mocked(console.log).mock.calls).toEqual(info);
    expect(console.warn).toHaveBeenCalledWith("[MCP-UI:WARN] warning");
    expect(console.error).toHaveBeenCalledWith(
      "[MCP-UI:ERROR] failed (server=demo, session=test, tool=lookup)",
      error,
    );
  });

  it("keeps the latest UI notifier active when an earlier host is removed", () => {
    logger.setLevel("debug");
    const notifyEarlier = vi.fn<UiNotify>();
    const notifyLatest = vi.fn<UiNotify>();
    const detachEarlier = attachHost({ notify: notifyEarlier });
    const detachLatest = attachHost({ notify: notifyLatest });

    logger.debug("debug");
    logger.info("info");
    logger.warn("warning");
    detachEarlier();
    logger.error("failed", new Error("offline"));
    writeTerminalLog("open browser");
    writeTerminalWarn("config issue");
    writeTerminalError("auth failed");

    expect(notifyEarlier).not.toHaveBeenCalled();
    expect(notifyLatest.mock.calls).toEqual([
      ["[MCP-UI:WARN] warning", "warning"],
      ["[MCP-UI:ERROR] failed: offline", "error"],
      ["open browser", "info"],
      ["config issue", "warning"],
      ["auth failed", "error"],
    ]);
    for (const method of ["debug", "log", "warn", "error"] as const) {
      expect(console[method]).not.toHaveBeenCalled();
    }

    detachLatest();
    writeTerminalLog("terminal restored");
    expect(console.log).toHaveBeenCalledWith("terminal restored");
  });

  it("mirrors UI diagnostics to stderr without writing to stdout", () => {
    vi.stubEnv("MCP_UI_DEBUG", "1");
    attachHost({ notify: vi.fn<UiNotify>() });
    logger.info("mirrored info");
    writeTerminalLog("mirrored raw log");
    writeTerminalError("failed terminal operation");
    expect(console.error).toHaveBeenCalledWith("[MCP-UI] mirrored info");
    expect(console.error).toHaveBeenCalledWith("mirrored raw log");
    expect(console.error).toHaveBeenCalledWith("failed terminal operation");
    expect(console.log).not.toHaveBeenCalled();
  });

  it("keeps diagnostics on stderr for a headless host", () => {
    attachHost({});
    logger.info("muted info");
    logger.error("failed", new Error("offline"));
    writeTerminalError("failed terminal operation");
    expect(console.error).toHaveBeenCalledWith("[MCP-UI:ERROR] failed", expect.any(Error));
    expect(console.error).toHaveBeenCalledWith("failed terminal operation");
    expect(console.log).not.toHaveBeenCalled();
  });

  it("strips terminal control sequences from notifications while preserving useful newlines", () => {
    const notify = vi.fn<UiNotify>();
    attachHost({ notify });
    logger.warn("MCP: refused skill \u001b]52;c;Y2xpcGJvYXJk\u0007\u001b[31mbad\u001b[0m\u009b2J");
    writeTerminalWarn("Config issue: \u001b]0;spoofed-title\u0007\u001b[1mwarn\u001b[0m");
    writeTerminalError("Failure: \u001b]52;c;line1\nline2\u0007tail");
    writeTerminalLog("MCP Auth: Open this URL:\nhttps://example.test/auth");

    expect(notify.mock.calls).toEqual([
      ["[MCP-UI:WARN] MCP: refused skill bad", "warning"],
      ["Config issue: warn", "warning"],
      ["Failure: tail", "error"],
      ["MCP Auth: Open this URL:\nhttps://example.test/auth", "info"],
    ]);
  });
});
