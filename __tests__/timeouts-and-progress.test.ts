import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, onTestFinished, beforeAll } from "vitest";
import { initTheme, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import { McpServerManager } from "../server-manager.ts";
import { executeCall } from "../proxy-modes.ts";
import { buildToolMetadata } from "../tool-metadata.ts";
import { createTestState } from "./test-state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";

import { fileURLToPath } from "node:url";
import { createDirectToolExecutor } from "../direct-tools.ts";
import { executeResourceRead } from "../resource-tools.ts";
import { startModernServer, updateTexts, writeSseEvent } from "./timeouts-and-progress-fixture.ts";

beforeAll(() => {
  initTheme();
});

describe("MCP progress across request timeouts", () => {
  it.each(["direct", "proxy"] as const)(
    "resets SDK timeout across the timer boundary on notifications/progress and streams sanitized %s updates",
    async (entry) => {
      const server = await startModernServer(async (_req, res, body) => {
        if (body.method !== "tools/call") {
          return false;
        }
        const token = body.params?._meta?.progressToken;
        assert(token !== undefined, "expected SDK progressToken on request _meta");
        res.writeHead(200, { "content-type": "text/event-stream" });
        const steps = [
          { progress: 1, total: 4, message: "Step 1\n\x1b[31mstyled\x1b[0m\r\nline" },
          { progress: 2, total: 4 },
          { progress: 3, total: 4, message: "   \n\t  " },
          { progress: 4, total: 4, message: "Finalizing" },
        ];
        for (const step of steps) {
          await delay(140);
          writeSseEvent(res, {
            jsonrpc: "2.0",
            method: "notifications/progress",
            params: { progressToken: token, ...step },
          });
        }
        await delay(40);
        writeSseEvent(res, {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            resultType: "complete",
            content: [{ type: "text", text: "finished after progress" }],
          },
        });
        res.end();
        return true;
      });

      const manager = new McpServerManager();
      onTestFinished(() => manager.closeAll());
      const definition = {
        url: server.url,
        auth: false as const,
        requestTimeoutMs: 350,
      };
      const state = createTestState({
        manager,
        config: { mcpServers: { worker: definition }, settings: { toolPrefix: "server" } },
        toolMetadata: new Map([
          [
            "worker",
            [
              {
                name: "worker_slow_work",
                originalName: "slow_work",
                description: "Long tool with progress",
                inputSchema: { type: "object" },
              },
            ],
          ],
        ]),
      });

      const updates: Array<AgentToolResult<Record<string, unknown>>> = [];
      const onUpdate = (partial: AgentToolResult<Record<string, unknown>>) => {
        updates.push(partial);
      };
      const startedAt = performance.now();

      let output: AgentToolResult<Record<string, unknown>>;
      if (entry === "direct") {
        const host = await createTestExtensionContext();
        onTestFinished(host.dispose);
        const execute = createDirectToolExecutor(
          () => state,
          () => null,
          {
            serverName: "worker",
            originalName: "slow_work",
            prefixedName: "worker_slow_work",
            description: "Long tool with progress",
          },
        );
        output = await execute(
          "call-progress",
          {},
          undefined,
          onUpdate,
          host.runner.createToolContext("call-progress", state.owner.signal),
        );
      } else {
        output = await executeCall(state, {
          toolName: "worker_slow_work",
          args: {},
          onUpdate,
        });
      }

      const elapsedMs = performance.now() - startedAt;
      // Cross the 350ms requestTimeoutMs boundary (~600ms total across 4 progress ticks).
      expect(elapsedMs).toBeGreaterThanOrEqual(500);
      expect(output.details["error"], String(output.details["message"])).toBeUndefined();
      const first = output.content[0];
      assert(first?.type === "text");
      expect(first.text).toBe("finished after progress");
      expect(updateTexts(updates)).toEqual([
        "Connecting to worker…",
        "Step 1 styled line",
        "Progress 2/4",
        "Progress 3/4",
        "Finalizing",
      ]);
      expect(updates[0]?.details).toEqual({ server: "worker" });
      for (const progressUpdate of updates.slice(1)) {
        expect(progressUpdate.details).toEqual({ server: "worker", tool: "slow_work" });
      }
    },
  );

  it("streams notifications/progress and resets timeout for resource reads across the timer boundary", async () => {
    const server = await startModernServer(async (_req, res, body) => {
      if (body.method !== "resources/read") {
        return false;
      }
      const token = body.params?._meta?.progressToken;
      assert(token !== undefined);
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let step = 1; step <= 3; step += 1) {
        await delay(140);
        writeSseEvent(res, {
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: { progressToken: token, progress: step, total: 3, message: `Reading ${step}/3` },
        });
      }
      await delay(40);
      writeSseEvent(res, {
        jsonrpc: "2.0",
        id: body.id,
        result: {
          resultType: "complete",
          ttlMs: 60_000,
          cacheScope: "private",
          contents: [{ uri: "report://slow", text: "complete report body" }],
        },
      });
      res.end();
      return true;
    });

    const manager = new McpServerManager();
    onTestFinished(() => manager.closeAll());
    const definition = { url: server.url, auth: false as const, requestTimeoutMs: 300 };
    const connection = await manager.connect("reports", definition);
    const state = createTestState({
      manager,
      config: { mcpServers: { reports: definition }, settings: { toolPrefix: "server" } },
      toolMetadata: new Map([
        [
          "reports",
          buildToolMetadata({
            tools: connection.tools,
            resources: connection.resources,
            definition,
            serverName: "reports",
            prefix: "server",
          }).metadata,
        ],
      ]),
    });

    const updates: Array<AgentToolResult<Record<string, unknown>>> = [];
    const startedAt = performance.now();
    const output = await executeResourceRead(state, {
      server: "reports",
      uri: "report://slow",
      onUpdate: (partial) => updates.push(partial),
    });

    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(400);
    expect(output.details["error"], String(output.details["message"])).toBeUndefined();
    const first = output.content[0];
    assert(first?.type === "text");
    expect(first.text).toContain("complete report body");
    expect(updateTexts(updates)).toEqual(["Reading 1/3", "Reading 2/3", "Reading 3/3"]);
  });

  it("resets SDK timeout across the timer boundary over a real stdio server and streams progress updates", async () => {
    const fixturePath = fileURLToPath(
      new URL("./fixtures/progress-stdio-server.ts", import.meta.url),
    );
    const manager = new McpServerManager();
    onTestFinished(() => manager.closeAll());
    const definition = {
      command: process.execPath,
      args: [fixturePath],
      requestTimeoutMs: 2000,
    };
    const connection = await manager.connect("stdio_worker", definition);
    definition.requestTimeoutMs = 130;
    const state = createTestState({
      manager,
      config: { mcpServers: { stdio_worker: definition }, settings: { toolPrefix: "server" } },
      toolMetadata: new Map([
        [
          "stdio_worker",
          buildToolMetadata({
            tools: connection.tools,
            resources: [],
            definition,
            serverName: "stdio_worker",
            prefix: "server",
          }).metadata,
        ],
      ]),
    });

    const updates: Array<AgentToolResult<Record<string, unknown>>> = [];
    const startedAt = performance.now();
    const output = await executeCall(state, {
      toolName: "stdio_worker_slow_stdio",
      args: {},
      onUpdate: (partial) => updates.push(partial),
    });

    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(260);
    expect(output.details["error"], String(output.details["message"])).toBeUndefined();
    const first = output.content[0];
    assert(first?.type === "text");
    expect(first.text).toBe("stdio progress ok");
    expect(updateTexts(updates)).toEqual([
      "Stdio step 1/4",
      "Stdio step 2/4",
      "Stdio step 3/4",
      "Stdio step 4/4",
    ]);
    for (const progressUpdate of updates) {
      expect(progressUpdate.details).toEqual({ server: "stdio_worker", tool: "slow_stdio" });
    }
  });

  it("restores the full requestTimeoutMs on progress after a same-connection modern transport retry", async () => {
    let attempts = 0;
    const server = await startModernServer(async (_req, res, body) => {
      if (body.method !== "tools/call") {
        return false;
      }
      attempts += 1;
      const token = body.params?._meta?.progressToken;
      assert(token !== undefined);
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (attempts === 1) {
        res.write(": open\n\n");
        await delay(160);
        res.destroy();
        return true;
      }
      await delay(30);
      writeSseEvent(res, {
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken: token, progress: 1, total: 2, message: "Retried step 1" },
      });
      // Exceeds the ~100ms leftover from attempt 1 while staying below the full 260ms timeout.
      await delay(170);
      writeSseEvent(res, {
        jsonrpc: "2.0",
        id: body.id,
        result: {
          resultType: "complete",
          content: [{ type: "text", text: "retried after progress" }],
        },
      });
      res.end();
      return true;
    });

    const manager = new McpServerManager();
    onTestFinished(() => manager.closeAll());
    const definition = {
      url: server.url,
      auth: false as const,
      requestTimeoutMs: 260,
      retryOnTransportFailure: true,
    };
    const connection = await manager.connect("retryable", definition);
    const state = createTestState({
      manager,
      config: { mcpServers: { retryable: definition }, settings: { toolPrefix: "server" } },
      toolMetadata: new Map([
        [
          "retryable",
          buildToolMetadata({
            tools: connection.tools,
            resources: [],
            definition,
            serverName: "retryable",
            prefix: "server",
          }).metadata,
        ],
      ]),
    });

    const updates: Array<AgentToolResult<Record<string, unknown>>> = [];
    const output = await executeCall(state, {
      toolName: "retryable_slow_work",
      args: {},
      onUpdate: (partial) => updates.push(partial),
    });

    expect(attempts).toBe(2);
    expect(output.details["error"], String(output.details["message"])).toBeUndefined();
    const first = output.content[0];
    assert(first?.type === "text");
    expect(first.text).toBe("retried after progress");
    expect(updateTexts(updates)).toEqual(["Retried step 1"]);
  });
});
