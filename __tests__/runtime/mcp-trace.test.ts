import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Client, InMemoryTransport, type MessageExtraInfo } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  createMcpTraceEvent,
  createMcpTraceWriter,
  isMcpTraceEnabled,
  McpTraceWriter,
  redactTraceText,
  type McpTraceEvent,
  type McpTraceObserver,
  type McpTraceWriterOptions,
  wrapTransportWithMcpTrace,
} from "../../mcp-trace.ts";
import type { ServerDefinition } from "../../types.ts";

async function makeTempDir(prefix = "pi-mcp-trace-"): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function tracePath(): Promise<string> {
  return join(await makeTempDir(), "trace.jsonl");
}

function makeSampleEvent(overrides: Partial<McpTraceEvent> = {}): McpTraceEvent {
  return {
    version: 1,
    timestamp: new Date().toISOString(),
    direction: "outbound",
    server: "s1",
    transport: "stdio",
    kind: "notification",
    status: "sent",
    method: "notifications/initialized",
    ...overrides,
  };
}

async function observedClient(observer: McpTraceObserver) {
  const server = new McpServer({ name: "traced-server", version: "1" });
  const received: string[] = [];
  server.registerTool("echo", { inputSchema: z.object({ text: z.string() }) }, ({ text }) => {
    received.push(text);
    return { content: [{ type: "text", text }] };
  });
  const client = new Client({ name: "traced-client", version: "1" });
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(wrapTransportWithMcpTrace(clientTransport, "demo", "unknown", observer));
  return { client, received };
}

describe("MCP protocol tracing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is disabled unless global or per-server tracing is explicitly enabled", () => {
    const debugDefinition: ServerDefinition = { command: "node", debug: true };
    expect(isMcpTraceEnabled({})).toBe(false);
    expect(isMcpTraceEnabled(debugDefinition)).toBe(false);
    expect(isMcpTraceEnabled({ trace: false }, { enabled: true })).toBe(false);
    expect(isMcpTraceEnabled({}, { enabled: true })).toBe(true);
    expect(isMcpTraceEnabled({ trace: true })).toBe(true);
  });

  it("writes a metadata-only event with redacted identifiers and no payload", () => {
    const event = createMcpTraceEvent({
      direction: "outbound",
      server: "server https://user:secret@example.test/mcp",
      transport: "streamable-http",
      message: {
        jsonrpc: "2.0",
        id: "request-secret-token",
        method: "tools/call",
        params: { name: "private", arguments: { token: "do-not-write" } },
      },
      status: "sent",
    });

    expect(event).toMatchObject({
      version: 1,
      direction: "outbound",
      transport: "streamable-http",
      kind: "request",
      method: "tools/call",
      status: "sent",
    });
    expect(JSON.stringify(event)).not.toContain("do-not-write");
    expect(JSON.stringify(event)).not.toContain("example.test");
    expect(JSON.stringify(event)).not.toContain("request-secret-token");
    expect(event).not.toHaveProperty("params");

    const sensitiveMetadata = createMcpTraceEvent({
      direction: "inbound",
      server: "server ftp://example.test/mcp file:///private/path",
      transport: "streamable-http",
      message: { jsonrpc: "2.0", id: "opaque-sensitive-id", result: {} },
      status: "received",
      relatedRequestId: "request-without-a-keyword",
    });
    expect(sensitiveMetadata.id).toBe("opaque-sensitive-id");
    expect(sensitiveMetadata.relatedRequestId).toBe("request-without-a-keyword");
    expect(JSON.stringify(sensitiveMetadata)).not.toContain("example.test");
    expect(JSON.stringify(sensitiveMetadata)).not.toContain("private/path");
  });

  it("appends without truncating shared explicit trace files and rotates pre-existing over-budget files", async () => {
    const dir = await makeTempDir("pi-mcp-trace-shared-");
    const explicitFile = join(dir, "shared-trace.jsonl");
    await writeFile(explicitFile, "", "utf8");

    const writerOne = createMcpTraceWriter(dir, { enabled: true, file: explicitFile });
    writerOne.write(makeSampleEvent({ server: "s1" }));
    await writerOne.flush(true);

    const writerTwo = createMcpTraceWriter(dir, { enabled: true, file: explicitFile });
    writerTwo.write(
      makeSampleEvent({
        direction: "inbound",
        server: "s2",
        status: "received",
        method: "notifications/tools/list_changed",
      }),
    );
    await writerTwo.flush(true);

    const lines = (await readFile(explicitFile, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ server: "s1" });
    expect(JSON.parse(lines[1] ?? "{}")).toMatchObject({ server: "s2" });

    const defaultNoTruncate = new McpTraceWriter({ filePath: explicitFile });
    await defaultNoTruncate.flush(true);
    expect((await readFile(explicitFile, "utf8")).trim().split("\n")).toHaveLength(2);

    const cappedFile = join(dir, "capped-trace.jsonl");
    const priorContent = `${"x".repeat(400)}\n`;
    await writeFile(cappedFile, priorContent, "utf8");
    const rotatedWriter = createMcpTraceWriter(dir, {
      enabled: true,
      file: cappedFile,
      maxBytes: 256,
    });
    rotatedWriter.write(makeSampleEvent({ server: "fresh" }));
    await rotatedWriter.flush(true);
    expect(rotatedWriter.isDisabled).toBe(false);
    expect(rotatedWriter.stats.events).toBe(1);
    expect(await readFile(`${cappedFile}.1`, "utf8")).toBe(priorContent);
    const rotatedLines = (await readFile(cappedFile, "utf8")).trim().split("\n");
    expect(rotatedLines).toHaveLength(1);
    expect(JSON.parse(rotatedLines[0] ?? "{}")).toMatchObject({ server: "fresh" });
  });

  it("sets private trace file modes without changing directories and emits one sanitized diagnostic", async () => {
    const root = await makeTempDir("ws5-trace-");
    const directory = join(root, "traces");
    const filePath = join(directory, "trace.jsonl");
    await mkdir(directory, { mode: 0o755 });
    await chmod(directory, 0o755);
    await writeFile(filePath, "previous\n", { mode: 0o644 });
    await chmod(filePath, 0o644);

    const writer = new McpTraceWriter({ filePath });
    writer.write(
      createMcpTraceEvent({
        direction: "inbound",
        server: "srv",
        transport: "stdio",
        message: { jsonrpc: "2.0", method: "notifications/ping", params: {} },
        status: "received",
      }),
    );
    await writer.flush(true);
    expect((await stat(directory)).mode & 0o777).toBe(0o755);
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failing = new McpTraceWriter({
      filePath: join(root, "unused", "trace.jsonl"),
      writeFile: async () => {
        throw new Error("disk \u001b[31mfull\u001b[0m\r\nfailed");
      },
    });
    await failing.flush();
    await failing.flush();
    expect(warn).toHaveBeenCalledTimes(1);
    const diagnostic = String(warn.mock.calls[0]?.[0]);
    expect(diagnostic).toContain("MCP trace persistence failed");
    expect(diagnostic).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it("bounds metadata strings and rejects events over the file limit", async () => {
    const filePath = await tracePath();
    const append = vi.fn<NonNullable<McpTraceWriterOptions["appendFile"]>>().mockResolvedValue();
    const writer = new McpTraceWriter({ filePath, maxBytes: 20, maxEvents: 2, appendFile: append });
    writer.write(
      createMcpTraceEvent({
        direction: "inbound",
        server: "s",
        transport: "stdio",
        message: { jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} },
        status: "received",
      }),
    );
    await writer.flush(true);
    expect(append).not.toHaveBeenCalled();
    expect(await readFile(filePath, "utf8")).toBe("");
    expect(writer.stats.events).toBe(0);
    expect(writer.isDisabled).toBe(true);
  });

  it.each([new Error("disk full"), "disk full", { code: "EIO" }])(
    "isolates writer failures, preserves callbacks and rejects with the original strict-flush failure: %j",
    async (failure) => {
      const append = vi
        .fn<NonNullable<McpTraceWriterOptions["appendFile"]>>()
        .mockRejectedValue(failure);
      const writer = new McpTraceWriter({ filePath: await tracePath(), appendFile: append });
      const { client, received } = await observedClient({
        record: (event) => writer.write(event),
      });
      const result = await client.callTool({
        name: "echo",
        arguments: { text: "still connected" },
      });
      await writer.flush();

      expect(received).toEqual(["still connected"]);
      expect(result.content).toEqual([{ type: "text", text: "still connected" }]);
      expect(writer.isDisabled).toBe(true);
      await expect(writer.flush(true)).rejects.toBe(failure);
    },
  );

  it("does not let a throwing observer break transport callbacks", async () => {
    const { client, received } = await observedClient({
      record: () => {
        throw new Error("trace failure");
      },
    });
    const result = await client.callTool({
      name: "echo",
      arguments: { text: "observer survived" },
    });
    expect(received).toEqual(["observer survived"]);
    expect(result.content).toEqual([{ type: "text", text: "observer survived" }]);
  });

  it("aborts queued writes after an append failure while flushing writes queued before a budget stop", async () => {
    const filePath = await tracePath();
    const failure = new Error("ENOSPC");
    const append = vi
      .fn<NonNullable<McpTraceWriterOptions["appendFile"]>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue();
    const writer = new McpTraceWriter({ filePath, appendFile: append });
    const makeEvent = (id: number) =>
      createMcpTraceEvent({
        direction: "outbound",
        server: "demo",
        transport: "stdio",
        message: { jsonrpc: "2.0", id, method: "tools/list", params: {} },
        status: "sent",
      });

    writer.write(makeEvent(1));
    writer.write(makeEvent(2));
    writer.write(makeEvent(3));
    await writer.flush();
    expect(append).toHaveBeenCalledTimes(1);
    expect(writer.isDisabled).toBe(true);
    await expect(writer.flush(true)).rejects.toBe(failure);

    const budgetPath = await tracePath();
    const first = makeEvent(10);
    const firstBytes = Buffer.byteLength(`${JSON.stringify(first)}\n`, "utf8");
    const budgetWriter = new McpTraceWriter({ filePath: budgetPath, maxBytes: firstBytes + 5 });
    budgetWriter.write(first);
    budgetWriter.write(makeEvent(11));
    await budgetWriter.flush(true);
    expect(budgetWriter.isDisabled).toBe(true);
    expect(await readFile(budgetPath, "utf8")).toBe(`${JSON.stringify(first)}\n`);
  });

  it("measures real RPC round-trip durationMs, propagates relatedRequestId, and records send errors", async () => {
    const server = new McpServer(
      { name: "trace-timing", version: "1" },
      { capabilities: { prompts: {} } },
    );
    server.registerTool("slow", { inputSchema: z.object({}) }, async () => {
      await delay(30);
      return { content: [{ type: "text", text: "done" }] };
    });
    server.server.setRequestHandler("prompts/get", async () => {
      await delay(30);
      throw new Error("boom");
    });

    const events: McpTraceEvent[] = [];
    const client = new Client({ name: "trace-client", version: "1" });
    onTestFinished(async () => {
      await client.close();
      await server.close();
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(
      wrapTransportWithMcpTrace(clientTransport, "timed", "stdio", {
        record: (event) => events.push(event),
      }),
    );

    const result = await client.callTool({ name: "slow", arguments: {} });
    expect(result.content).toEqual([{ type: "text", text: "done" }]);

    const callReq = events.find(
      (e) => e.direction === "outbound" && e.kind === "request" && e.method === "tools/call",
    );
    const callRes = events.find(
      (e) => e.direction === "inbound" && e.kind === "response" && e.id === callReq?.id,
    );
    expect(callReq).toBeDefined();
    expect(callReq?.durationMs).toBeUndefined();
    expect(callRes?.durationMs).toBeGreaterThanOrEqual(20);

    await expect(client.getPrompt({ name: "missing" })).rejects.toThrow("boom");
    const errRes = events.find(
      (e) => e.direction === "inbound" && e.kind === "response" && e.status === "error",
    );
    expect(errRes?.durationMs).toBeGreaterThanOrEqual(20);

    const pair = InMemoryTransport.createLinkedPair();
    onTestFinished(async () => {
      await pair[0].close();
      await pair[1].close();
    });
    const standaloneEvents: McpTraceEvent[] = [];
    const standalone = wrapTransportWithMcpTrace(pair[0], "standalone", "stdio", {
      record: (event) => standaloneEvents.push(event),
    });
    Reflect.set(standalone, "onmessage", () => {});
    const inboundExtra: MessageExtraInfo = Object.assign(
      { request: new Request("https://unused.invalid/mcp") } satisfies MessageExtraInfo,
      { relatedRequestId: "parent-req-1" },
    );
    standalone.onmessage?.(
      { jsonrpc: "2.0", id: "srv-req-77", method: "sampling/createMessage", params: {} },
      inboundExtra,
    );
    const serverInbound = standaloneEvents.find(
      (e) => e.direction === "inbound" && e.id === "srv-req-77",
    );
    expect(serverInbound?.relatedRequestId).toBe("parent-req-1");
    expect(JSON.stringify(serverInbound)).not.toContain("[REDACTED_ID]");

    await delay(20);
    await standalone.send(
      { jsonrpc: "2.0", id: "srv-req-77", result: {} },
      { relatedRequestId: "srv-req-77" },
    );
    const serverOutbound = standaloneEvents.find(
      (e) => e.direction === "outbound" && e.id === "srv-req-77",
    );
    expect(serverOutbound?.relatedRequestId).toBe("srv-req-77");
    expect(serverOutbound?.durationMs).toBeGreaterThanOrEqual(15);

    const [closedTransport, peer] = InMemoryTransport.createLinkedPair();
    const errorEvents: McpTraceEvent[] = [];
    wrapTransportWithMcpTrace(closedTransport, "srv", "unknown", {
      record: (event) => errorEvents.push(event),
    });
    await peer.close();
    await expect(
      closedTransport.send({ jsonrpc: "2.0", id: "srv-1", method: "ping" }),
    ).rejects.toThrow("Not connected");
    expect(errorEvents).toMatchObject([{ direction: "outbound", id: "srv-1", status: "error" }]);
  });

  it("redacts sensitive words, guards non-positive maxLength, and preserves surrogate pairs", () => {
    expect(redactTraceText("anything", 0)).toBe("");
    expect(redactTraceText("secret", 0)).toBe("");
    expect(redactTraceText("anything", -4)).toBe("");

    for (const sensitive of [
      "access_token",
      "client_secret",
      "x_api_key",
      "apiKey",
      "oauthToken",
      "IDToken",
      "AWSSecretAccessKey",
      "clientIDToken",
      "userPassword",
      "PassWord=hunter2",
      "ToKeN=abc",
      "session_cookie",
      "authorizationHeader",
    ]) {
      expect(redactTraceText(sensitive)).toBe("[REDACTED]");
    }

    for (const safe of ["tokenizer", "secretariat", "IDTokenizer", "opaque-sensitive-id"]) {
      expect(redactTraceText(safe)).toBe(safe);
    }

    const truncated = redactTraceText("ab😀cd", 4);
    expect(truncated).toBe("ab…");
    expect(truncated.includes("\ud83d")).toBe(false);
    expect(redactTraceText("😀bc", 2)).toBe("…");
  });
});
