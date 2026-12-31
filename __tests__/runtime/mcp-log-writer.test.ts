import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readFile, rm, stat, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { logger } from "../../logger.ts";
import {
  MAX_MCP_LOG_BYTES,
  McpServerLog,
  formatMcpLogMessage,
  getDefaultMcpLogPath,
} from "../../mcp-log.ts";
import { createTestState } from "../test-state.ts";

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("MCP server logging (mcp.log) and structured logger", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes server notifications/message entries to <agentDir>/mcp.log via real SDK transport", async () => {
    const agentDir = await makeTempDir("pi-mcp-log-agent-");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    const server = new McpServer(
      { name: "log-demo", version: "1" },
      { capabilities: { logging: {} } },
    );
    server.registerTool("ping", { inputSchema: z.object({}) }, () => ({
      content: [{ type: "text", text: "ok" }],
    }));

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);

    const state = createTestState({
      config: { mcpServers: { demo: { url: "https://unused.invalid/mcp", auth: false } } },
    });
    onTestFinished(async () => {
      await state.owner.stop();
      await state.manager.closeAll();
      await server.close();
    });

    const connectSpy = vi.spyOn(Client.prototype, "connect").mockImplementation(function (
      this: Client,
      _transport,
      options,
    ) {
      connectSpy.mockRestore();
      return this.connect(clientTransport, options);
    });
    await state.manager.connect("demo", { url: "https://unused.invalid/mcp", auth: false });
    connectSpy.mockRestore();

    await server.server.notification({
      method: "notifications/message",
      params: {
        level: "warning",
        logger: "db",
        data: "slow query\nline two",
      },
    });
    await server.server.notification({
      method: "notifications/message",
      params: {
        level: "error",
        data: { code: 42 },
      },
    });

    const expectedPath = join(agentDir, "mcp.log");
    expect(getDefaultMcpLogPath()).toBe(expectedPath);
    await vi.waitFor(() => {
      expect(existsSync(expectedPath)).toBe(true);
      const contents = readFileSync(expectedPath, "utf8");
      expect(contents).toContain("[demo] warning db: slow query\n    line two");
      expect(contents).toContain('[demo] error {"code":42}');
    });
  });

  it("rotates mcp.log to mcp.log.1 once it reaches MAX_MCP_LOG_BYTES", async () => {
    const agentDir = await makeTempDir("pi-mcp-log-rotate-");
    const logPath = join(agentDir, "mcp.log");
    writeFileSync(logPath, Buffer.alloc(MAX_MCP_LOG_BYTES + 16, 0x78));

    const writer = new McpServerLog(logPath);
    writer.enqueue("alpha", { level: "info", data: "after-rotation" });
    await writer.close();

    expect(existsSync(`${logPath}.1`)).toBe(true);
    expect(statSync(`${logPath}.1`).size).toBe(MAX_MCP_LOG_BYTES + 16);
    expect(readFileSync(logPath, "utf8")).toContain("[alpha] info after-rotation");
  });

  it("streams enqueue() log notifications asynchronously and rotates past maxBytes", async () => {
    const agentDir = await makeTempDir("pi-mcp-log-async-");
    const logPath = join(agentDir, "mcp.log");
    const writer = new McpServerLog(logPath, 64);

    writer.enqueue("burst", { level: "info", data: "line-1" });
    writer.enqueue("burst", { level: "info", data: "line-2" });
    await writer.flush();

    const firstContents = await readFile(logPath, "utf8");
    expect(firstContents).toContain("[burst] info line-1");
    expect(firstContents).toContain("[burst] info line-2");

    writer.enqueue("burst", { level: "info", data: "after-async-rotate" });
    await writer.close();
    expect(existsSync(`${logPath}.1`)).toBe(true);
    expect(await readFile(`${logPath}.1`, "utf8")).toBe(firstContents);
    expect(await readFile(logPath, "utf8")).toContain("[burst] info after-async-rotate");
  });

  it("drops excess lines under WriteStream backpressure and reports the dropped count on drain", async () => {
    const agentDir = await makeTempDir("pi-mcp-log-bounded-");
    const logPath = join(agentDir, "mcp.log");
    const writer = new McpServerLog(logPath, MAX_MCP_LOG_BYTES, 64);

    for (let i = 0; i < 20; i += 1) {
      writer.enqueue("chatty", { level: "info", data: `backlog-line-${i}` });
    }
    await writer.close();

    const contents = await readFile(logPath, "utf8");
    expect(contents).toContain("[chatty] info backlog-line-0");
    expect(contents).not.toContain("[chatty] info backlog-line-19");
    expect(contents).toMatch(
      /\[mcp-log\] warning dropped \d+ log messages \(backpressure or line size limit\)/,
    );
  });

  it("drops oversized individual log records before writing or rotating", async () => {
    const agentDir = await makeTempDir("pi-mcp-log-oversized-");
    const logPath = join(agentDir, "mcp.log");
    const writer = new McpServerLog(logPath, 512, undefined, 128);

    const oversizedPayload = "x".repeat(400);
    writer.enqueue("huge", { level: "info", data: oversizedPayload });
    writer.enqueue("ok", { level: "info", data: "small-line" });
    await writer.close();

    expect(existsSync(`${logPath}.1`)).toBe(false);
    const contents = await readFile(logPath, "utf8");
    expect(contents).not.toContain(oversizedPayload);
    expect(contents).toContain("[ok] info small-line");
    expect(contents).toContain(
      "[mcp-log] warning dropped 1 log message (backpressure or line size limit)",
    );
  });

  it("reopens mcp.log when another session rotates it to mcp.log.1", async () => {
    const agentDir = await makeTempDir("pi-mcp-log-external-rotate-");
    const logPath = join(agentDir, "mcp.log");
    const writer = new McpServerLog(logPath);

    writer.enqueue("session-1", { level: "info", data: "before-external-rotate" });
    await writer.flush();

    renameSync(logPath, `${logPath}.1`);
    writeFileSync(logPath, "2026-01-01T00:00:00.000Z [session-2] info after-rotate\n");

    writer.enqueue("session-1", { level: "info", data: "after-external-rotate" });
    await writer.close();

    const rotated = await readFile(`${logPath}.1`, "utf8");
    const active = await readFile(logPath, "utf8");
    expect(rotated).toContain("[session-1] info before-external-rotate");
    expect(rotated).not.toContain("after-external-rotate");
    expect(active).toContain("[session-2] info after-rotate");
    expect(active).toContain("[session-1] info after-external-rotate");
  });

  it("waits for an in-flight close() to finish flushing queued bytes before flush() resolves", async () => {
    const dir = await makeTempDir("pi-mcp-log-close-flush-");
    const logPath = join(dir, "mcp.log");
    const probePath = join(dir, "probe.log");
    const handle = await open(probePath, "a", 0o600);
    const hasSameAppendFile = (
      candidate: unknown,
      file: FileHandle,
    ): candidate is Pick<FileHandle, "appendFile"> =>
      typeof candidate === "object" &&
      candidate !== null &&
      "appendFile" in candidate &&
      candidate.appendFile === file.appendFile;
    const prototype: unknown = Object.getPrototypeOf(handle);
    const isProto = hasSameAppendFile(prototype, handle);
    await handle.close();
    if (!isProto) {
      throw new Error("FileHandle prototype does not expose appendFile");
    }
    const originalAppendFile = prototype.appendFile;

    const entered = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();

    vi.spyOn(prototype, "appendFile").mockImplementationOnce(async function (
      this: FileHandle,
      data,
      options,
    ) {
      entered.resolve(undefined);
      await gate.promise;
      return originalAppendFile.call(this, data, options);
    });

    const writer = new McpServerLog(logPath);
    writer.enqueue("race", { level: "info", data: "queued-before-close" });
    await entered.promise;

    const closing = writer.close();
    let flushSettled = false;
    const flushing = (async () => {
      await writer.flush();
      flushSettled = true;
    })();

    await delay(25);
    expect(flushSettled).toBe(false);

    gate.resolve(undefined);
    await Promise.all([closing, flushing]);
    expect(flushSettled).toBe(true);
    expect(await readFile(logPath, "utf8")).toContain("[race] info queued-before-close");
  });

  it("sanitizes mcp.log text and enforces private file modes without changing existing directories", async () => {
    const formatted = formatMcpLogMessage("srv", {
      level: "info",
      logger: "db",
      data: "first\tcolumn\r\nsecond\rthird\u001b[31mred\u001b[0m\u001b]0;title\u0007",
    });
    expect(formatted).toContain("first\tcolumn\n    second\n    thirdred");
    expect(formatted).not.toContain("title");
    expect(formatted).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\r]/);

    const root = await makeTempDir("ws5-log-");
    const directory = join(root, "logs");
    const logPath = join(directory, "mcp.log");
    await mkdir(directory, { mode: 0o755 });
    await chmod(directory, 0o755);
    writeFileSync(logPath, "existing\n", { mode: 0o644 });
    await chmod(logPath, 0o644);

    const writer = new McpServerLog(logPath);
    writer.enqueue("srv", { level: "info", data: "entry" });
    await writer.close();

    expect((await stat(directory)).mode & 0o777).toBe(0o755);
    expect((await stat(logPath)).mode & 0o777).toBe(0o600);
  });

  it("serializes Error values in structured logger metadata", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    logger.warn("failed", {
      error: new Error("disk full"),
      nested: { error: new TypeError("bad shape") },
    });
    const message = String(warn.mock.calls[0]?.[0]);
    expect(message).toContain('error={"name":"Error","message":"disk full"}');
    expect(message).toContain('nested={"error":{"name":"TypeError","message":"bad shape"}}');
    expect(message).not.toContain("error={}");
  });
});
