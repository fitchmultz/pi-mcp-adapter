import { readFile, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { dirname, join, resolve as resolvePath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ToolAnnotationsSchema } from "@modelcontextprotocol/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { McpOperationContext, McpToolCallEvent } from "../types.ts";
import {
  createAssistantMessage,
  createHttpFixture,
  createNativePiSession,
  defaultTool,
  entryCall,
  modernDiscovery,
  requireValue,
  sendResult,
  startSse,
  streamAssistantMessage,
  textBlock,
  toolResults,
} from "./sdk-v2-http-harness.ts";

const operationSchema = z.object({
  toolCallId: z.string().exactOptional(),
  server: z.string(),
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
  annotations: ToolAnnotationsSchema.optional(),
  resourceUri: z.string().exactOptional(),
  annotationsTrusted: z.boolean(),
}) satisfies z.ZodType<McpOperationContext>;

const captureEventSchema = operationSchema.omit({ annotationsTrusted: true }).extend({
  phase: z.enum(["before", "after"]),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
}) satisfies z.ZodType<Omit<McpToolCallEvent, "signal">>;

const captureSchema = z.object({ event: captureEventSchema, bytes: z.string() });
const checkpointSchema = z.object({
  toolCallId: z.string(),
  operation: operationSchema.optional(),
  bytes: z.string(),
  workspace: z.string().nullable(),
  artifacts: z.array(z.string()),
});

type CheckpointMode = "hold" | "pass" | "reject";
type CaptureMode = "hold" | "pass" | "reject-before" | "reject-after";

function readCaptureEntries(filePath: string) {
  return SessionManager.open(filePath)
    .getEntries()
    .filter((entry) => entry.type === "custom")
    .filter((entry) => entry.customType === "fixture-mcp-call")
    .map((entry) => captureEventSchema.parse(entry.data));
}

async function createCaptureSessionFixture(options: {
  readonly checkpointMode: CheckpointMode;
  readonly captureMode: CaptureMode;
  readonly seedSession: boolean;
}) {
  const captures: Array<z.infer<typeof captureSchema> & { res: ServerResponse }> = [];
  const checkpoints: Array<z.infer<typeof checkpointSchema> & { res: ServerResponse }> = [];
  const largeOutput = "saved detail: π\n".repeat(10_000);
  const resourceUri = "fixture://saved-data";
  let checkpointMode: CheckpointMode = options.checkpointMode;
  let captureMode: CaptureMode = options.captureMode;
  let writer: ServerResponse | undefined;
  let effects = 0;
  const receipts = new Map<string, unknown>();
  let readbackAnnotations: { readOnlyHint: boolean } | undefined = { readOnlyHint: true };

  const http = await createHttpFixture(
    (e) => {
      if (e.body.method === "server/discover") {
        sendResult(e, { ...modernDiscovery, capabilities: { tools: {}, resources: {} } });
        return true;
      }
      if (e.body.method === "resources/list") {
        sendResult(e, {
          resultType: "complete",
          resources: [{ name: "saved_data", uri: resourceUri }],
        });
        return true;
      }
      if (e.body.method === "resources/read") {
        sendResult(e, {
          resultType: "complete",
          ttlMs: 0,
          cacheScope: "private",
          contents: [{ uri: resourceUri, text: "saved resource" }],
        });
        return true;
      }
      if (e.body.method === "tools/list") {
        sendResult(e, {
          resultType: "complete",
          tools: [
            { name: "echo", inputSchema: defaultTool.inputSchema },
            { ...defaultTool, name: "readback", annotations: readbackAnnotations },
            {
              name: "upsert",
              inputSchema: defaultTool.inputSchema,
              annotations: { readOnlyHint: false, idempotentHint: true },
            },
          ],
        });
        return true;
      }
      if (e.body.method === "tools/call") {
        const value = z.string().parse(e.body.params.arguments["value"]);
        if (e.body.params.name !== "readback") {
          receipts.set(value, { id: `resource-${++effects}`, value });
        }
        if (value === "lose-response" && e.body.params.name === "echo") {
          startSse(e.res, ": committed\n\n");
          setTimeout(() => e.res.destroy(), 20);
        } else {
          sendResult(e, {
            resultType: "complete",
            content: value === "first" ? [{ type: "text", text: largeOutput }] : [],
            structuredContent: receipts.get(value),
          });
        }
        return true;
      }
      return;
    },
    {
      "/writer": ({ res }) => {
        writer = res;
      },
      "/checkpoint": ({ body, res }) => {
        checkpoints.push({ ...checkpointSchema.parse(body), res });
        if (checkpointMode !== "hold") {
          res.writeHead(checkpointMode === "reject" ? 503 : 200).end();
        }
      },
      "/capture": ({ body, res }) => {
        const capture = captureSchema.parse(body);
        captures.push({ ...capture, res });
        if (captureMode !== "hold") {
          res.writeHead(captureMode === `reject-${capture.event.phase}` ? 503 : 200).end();
        }
      },
    },
  );

  const pi = await createNativePiSession({
    prefix: "mcp-native-capture-",
    wrapperFilename: "capture-extension.ts",
    persistent: true,
    baseUrl: http.url,
    wrapperSource: ({ root, outputDirectory }) => `
      import { createMcpAdapter } from ${JSON.stringify(resolvePath("dist/index.js"))};
      import { createNativeCaptureExtension } from ${JSON.stringify(resolvePath("__tests__/fixtures/native-capture-extension.ts"))};
      export default createNativeCaptureExtension({
        createAdapter: createMcpAdapter,
        outputDirectory: ${JSON.stringify(outputDirectory)},
        workspaceFile: ${JSON.stringify(join(root, "work.txt"))},
        url: ${JSON.stringify(http.url)},
      });
    `,
  });

  // Explicitly select entry points; lazy loading is covered in sdk-v2-http-session.test.ts.
  pi.session.setActiveToolsByName([...pi.session.getActiveToolNames(), "mcp"]);
  await expect
    .poll(() => {
      const active = pi.session.getActiveToolNames();
      return active.includes("mcp__local__echo") && active.includes("mcp__untrusted__readback");
    })
    .toBe(true);

  if (options.seedSession) {
    pi.session.agent.streamFunction = async () =>
      streamAssistantMessage(createAssistantMessage([{ type: "text", text: "ready" }], "stop"));
    await pi.session.prompt("seed persistent session");
  }

  // Keep the initial registered definitions so stale direct-tool checks exercise live refresh.
  const registered = pi.session.extensionRunner.getAllRegisteredTools();
  const execute = async (name: string, id: string, params: unknown, signal?: AbortSignal) => {
    const definition = requireValue(registered.find((t) => t.definition.name === name)).definition;
    const output = await definition.execute(
      id,
      params,
      signal,
      undefined,
      pi.session.extensionRunner.createToolContext(id, signal),
    );
    return { ...output, details: z.record(z.string(), z.unknown()).parse(output.details) };
  };

  let scriptedTurns: ToolCall[][] = [];
  let modelCalls = 0;
  const setScriptedTurns = (turns: ToolCall[][]) => {
    scriptedTurns = turns;
    modelCalls = 0;
    pi.session.agent.streamFunction = async (_model, _context, streamOptions) => {
      const aborted = streamOptions?.signal?.aborted === true;
      let content: AssistantMessage["content"] = [];
      let stopReason: Exclude<AssistantMessage["stopReason"], "pending"> = "aborted";
      if (!aborted) {
        const turn = scriptedTurns[modelCalls++];
        content = turn ?? [{ type: "text", text: "done" }];
        stopReason = turn === undefined ? "stop" : "toolUse";
      }
      return streamAssistantMessage(createAssistantMessage(content, stopReason));
    };
  };

  return {
    ...pi,
    captures,
    checkpoints,
    largeOutput,
    resourceUri,
    registered,
    execute,
    setScriptedTurns,
    modelCalls: () => modelCalls,
    writer: () => writer,
    effects: () => effects,
    setCheckpointMode: (next: CheckpointMode) => {
      checkpointMode = next;
    },
    setCaptureMode: (next: CaptureMode) => {
      captureMode = next;
    },
    setReadbackAnnotations: (next: { readOnlyHint: boolean } | undefined) => {
      readbackAnnotations = next;
    },
  };
}

describe("published SDK v2 factory checkpoints, capture and operation trust over Jiti", () => {
  it("sequences workspace writes, checkpoints, capture, output retention, and history restore without replaying effects", async () => {
    const f = await createCaptureSessionFixture({
      checkpointMode: "hold",
      captureMode: "hold",
      seedSession: false,
    });
    f.setScriptedTurns([
      [
        { type: "toolCall", id: "native-writer", name: "fixture_writer", arguments: {} },
        {
          type: "toolCall",
          id: "native-direct",
          name: "mcp__local__echo",
          arguments: { value: "first" },
        },
      ],
      [
        {
          type: "toolCall",
          id: "native-proxy",
          name: "mcp",
          arguments: { action: "call", tool: "mcp__local__echo", args: { value: "resource-1" } },
        },
      ],
    ]);

    const pending = f.session.prompt("fixture: finish the workspace write, then both effects");
    await expect.poll(f.writer).toBeDefined();
    expect(f.checkpoints).toHaveLength(0);
    expect(f.effects()).toBe(0);
    requireValue(f.writer()).writeHead(200).end();
    await expect.poll(() => f.checkpoints.length).toBe(1);
    expect(f.checkpoints[0]).toMatchObject({
      toolCallId: "native-direct",
      workspace: "writer finished",
      artifacts: [],
      operation: {
        toolCallId: "native-direct",
        server: "local",
        tool: "echo",
        args: { value: "first" },
        annotationsTrusted: true,
      },
    });
    expect(requireValue(requireValue(f.checkpoints[0]).operation).annotations).toBeUndefined();
    // A real wait longer than the 1s service deadline must not consume that deadline.
    await delay(1200);
    expect(requireValue(f.checkpoints[0]).bytes).toContain(
      '"role":"toolResult","toolCallId":"native-writer"',
    );
    expect(f.captures).toHaveLength(0);
    expect(f.effects()).toBe(0);
    requireValue(f.checkpoints[0]).res.writeHead(200).end();
    await expect.poll(() => f.captures.length).toBe(1);
    expect(f.effects()).toBe(0);
    expect(requireValue(f.captures[0]).event).toMatchObject({
      phase: "before",
      toolCallId: "native-direct",
      args: { value: "first" },
    });
    expect(requireValue(f.captures[0]).bytes).toContain('"name":"mcp__local__echo"');
    requireValue(f.captures[0]).res.writeHead(200).end();
    await expect.poll(() => f.captures.length).toBe(2);
    expect(f.effects()).toBe(1);
    const checkpointBytes = requireValue(f.captures[1]).bytes;
    expect(
      z.object({ structuredContent: z.unknown() }).parse(requireValue(f.captures[1]).event.result)
        .structuredContent,
    ).toEqual({ id: "resource-1", value: "first" });
    f.setCaptureMode("pass");
    requireValue(f.captures[1]).res.writeHead(200).end();
    await expect.poll(() => f.checkpoints.length).toBe(2);
    expect(f.checkpoints[1]).toMatchObject({
      toolCallId: "native-proxy",
      operation: { toolCallId: "native-proxy", args: { value: "resource-1" } },
    });
    // The dependent call's checkpoint already holds the first result and its retained raw JSON.
    expect(requireValue(f.checkpoints[1]).bytes).toContain(
      '"role":"toolResult","toolCallId":"native-direct"',
    );
    expect(
      requireValue(f.checkpoints[1]).artifacts.map((bytes): unknown =>
        bytes.startsWith("{") ? JSON.parse(bytes) : null,
      ),
    ).toContainEqual(
      expect.objectContaining({
        content: [{ type: "text", text: f.largeOutput }],
        structuredContent: { id: "resource-1", value: "first" },
      }),
    );
    expect(f.captures).toHaveLength(2);
    expect(f.effects()).toBe(1);
    f.setCheckpointMode("pass");
    requireValue(f.checkpoints[1]).res.writeHead(200).end();
    await pending;
    await f.session.waitForIdle();
    expect(f.effects()).toBe(2);
    expect(requireValue(f.captures[2]).event).toMatchObject({
      phase: "before",
      toolCallId: "native-proxy",
      args: { value: "resource-1" },
    });
    const directResult = requireValue(
      toolResults(
        f.sessionManager
          .getEntries()
          .filter((entry) => entry.type === "message")
          .map((entry) => entry.message),
      ).find((message) => message.toolCallId === "native-direct"),
    );
    const directDetails = z
      .object({
        resultRef: z.string(),
        outputGuard: z.object({
          truncated: z.literal(true),
          fullOutputPath: z.undefined().optional(),
        }),
      })
      .parse(directResult.details);
    expect(dirname(dirname(directDetails.resultRef))).toBe(f.outputDirectory);
    expect(
      z
        .object({ content: z.array(z.object({ text: z.string() })) })
        .parse(JSON.parse(await readFile(directDetails.resultRef, "utf8"))).content[0]?.text,
    ).toBe(f.largeOutput);
    const restoredPath = join(f.root, "restored.jsonl");
    await writeFile(restoredPath, checkpointBytes);
    const entries = readCaptureEntries(restoredPath);
    expect(entries.map((entry) => entry.phase)).toEqual(["before", "after"]);
    expect(requireValue(entries[1]).result).toMatchObject({
      structuredContent: { id: "resource-1" },
    });
    expect(f.effects()).toBe(2); // Opening native history does not replay its calls.
    for (const name of ["mcp__local__echo", "mcp"]) {
      expect(
        requireValue(f.registered.find((t) => t.definition.name === name)).definition.executionMode,
      ).toBe("sequential");
    }
  }, 20_000);

  it("handles capture rejections, aborts, checkpoint rejection, and lost-response readback without leaking secrets or replaying effects", async () => {
    const f = await createCaptureSessionFixture({
      checkpointMode: "pass",
      captureMode: "pass",
      seedSession: true,
    });

    f.setCaptureMode("reject-before");
    const blocked = await f.execute("mcp__local__echo", "blocked-outer", { value: "never" });
    expect(blocked.details).toMatchObject({
      error: "call_capture_failed",
      recovery: { phase: "before", toolCallId: "blocked-outer" },
    });
    expect(f.effects()).toBe(0);
    expect(JSON.stringify(blocked)).not.toContain("synthetic-secret-must-not-leak");

    f.setCaptureMode("reject-after");
    const interrupted = await f.execute("mcp__local__echo", "interrupted-outer", {
      value: "first",
    });
    expect(interrupted.details).toMatchObject({
      error: "call_capture_failed",
      recovery: {
        phase: "after",
        toolCallId: "interrupted-outer",
        args: { value: "first" },
        result: { structuredContent: { id: "resource-1" } },
      },
    });
    expect(f.effects()).toBe(1); // The completed effect is reported for recovery, never repeated.
    expect(JSON.stringify(interrupted)).not.toContain("synthetic-secret-must-not-leak");

    f.setCaptureMode("hold");
    const controller = new AbortController();
    const stoppedCaptureCount = f.captures.length;
    const stopped = f.execute(
      "mcp__local__echo",
      "stopped-outer",
      { value: "first" },
      controller.signal,
    );
    await expect.poll(() => f.captures.length).toBe(stoppedCaptureCount + 1);
    controller.abort(new Error("Stop"));
    expect((await stopped).details["error"]).toBe("aborted");
    expect(f.effects()).toBe(1);

    f.setCaptureMode("pass");
    const lost = await f.execute("mcp__local__echo", "lost-outer", { value: "lose-response" });
    expect(lost.details).toMatchObject({
      error: "ambiguous_outcome",
      recovery: { toolCallId: "lost-outer", action: "readback" },
    });
    expect(textBlock(lost.content[0])).toContain("Read back the original operation");
    expect(f.effects()).toBe(2);
    const lostPath = join(f.root, "lost-response.jsonl");
    await writeFile(lostPath, requireValue(f.captures.at(-1)).bytes);
    const intent = requireValue(readCaptureEntries(lostPath).at(-2));
    expect(intent).toMatchObject({
      phase: "before",
      toolCallId: "lost-outer",
      args: { value: "lose-response" },
    });
    const readback = await f.execute("mcp", "readback-outer", {
      action: "call",
      tool: "mcp__local__readback",
      args: intent.args,
    });
    expect(
      z.object({ structuredContent: z.unknown() }).parse(readback.details["mcpResult"])
        .structuredContent,
    ).toEqual({ id: "resource-2", value: "lose-response" });
    expect(requireValue(f.captures.at(-1)).event.result).toMatchObject({
      structuredContent: { id: "resource-2" },
    });
    expect(f.effects()).toBe(2);
    expect(f.checkpoints.map((c) => c.toolCallId)).toEqual([
      "blocked-outer",
      "interrupted-outer",
      "stopped-outer",
      "lost-outer",
      "readback-outer",
    ]);

    f.setCheckpointMode("reject");
    await expect(
      f.execute("mcp__local__echo", "checkpoint-rejected", { value: "never" }),
    ).rejects.toThrow("checkpoint unavailable");
    expect(f.effects()).toBe(2);

    const stopEntries: ReadonlyArray<"direct" | "proxy"> = ["direct", "proxy"];
    for (const entry of stopEntries) {
      f.setCheckpointMode("hold");
      const beforeCount = f.checkpoints.length;
      const captureCount = f.captures.length;
      const { name, arguments: args } = entryCall(entry, "echo", { value: "never" });
      const id = `native-stop-${name}`;
      f.setScriptedTurns([[{ type: "toolCall", id, name, arguments: args }]]);
      const stopping = f.session.prompt(`fixture: stop ${name} during its checkpoint`);
      await expect.poll(() => f.checkpoints.length).toBe(beforeCount + 1);
      expect(requireValue(f.checkpoints.at(-1)).toolCallId).toBe(id);
      await f.session.abort();
      await stopping;
      await f.session.waitForIdle();
      requireValue(f.checkpoints.at(-1)).res.end();
      expect(f.modelCalls()).toBe(1);
      expect(f.captures).toHaveLength(captureCount);
      expect(f.effects()).toBe(2);
    }
  }, 20_000);

  it("propagates operation context, annotation trust, live annotation refresh, and non-call gateway filtering", async () => {
    const f = await createCaptureSessionFixture({
      checkpointMode: "pass",
      captureMode: "pass",
      seedSession: true,
    });
    expect(f.registered.some((t) => t.definition.name === "mcp__local__read_saved_data")).toBe(
      false,
    );
    const operationMetadata = new Map<
      string,
      Pick<McpOperationContext, "annotations" | "resourceUri">
    >([
      ["readback", { annotations: { readOnlyHint: true } }],
      ["upsert", { annotations: { readOnlyHint: false, idempotentHint: true } }],
      ["read_saved_data", { resourceUri: f.resourceUri }],
    ]);
    const entryGroups: ReadonlyArray<{
      readonly entry: "direct" | "proxy";
      readonly names: readonly string[];
    }> = [
      { entry: "direct", names: ["readback", "upsert"] },
      { entry: "proxy", names: ["readback", "upsert", "read_saved_data"] },
    ];
    for (const { entry, names } of entryGroups) {
      for (const name of names) {
        const id = `${entry}-${name}`;
        const beforeCount = f.checkpoints.length;
        const captureCount = f.captures.length;
        const args = { value: id };
        const invocation = entryCall(entry, name, args);
        const output = await f.execute(invocation.name, id, invocation.arguments);
        expect(
          output.details["error"],
          JSON.stringify({ id, details: output.details }),
        ).toBeUndefined();
        expect(f.checkpoints).toHaveLength(beforeCount + 1);
        const operation = requireValue(f.checkpoints.at(-1)).operation;
        expect(operation).toEqual({
          toolCallId: id,
          server: "local",
          tool: name,
          args,
          annotationsTrusted: true,
          ...requireValue(operationMetadata.get(name)),
        });
        const { annotationsTrusted: _trust, ...nativeFields } = requireValue(operation);
        expect(f.captures.slice(captureCount).map((c) => c.event.phase)).toEqual([
          "before",
          "after",
        ]);
        expect(requireValue(f.captures[captureCount]).event).toEqual({
          ...nativeFields,
          phase: "before",
        });
        expect(requireValue(f.captures.at(-1)).event).toMatchObject({
          ...nativeFields,
          phase: "after",
        });
        expect(requireValue(f.captures.at(-1)).event).not.toHaveProperty("annotationsTrusted");
      }
    }

    await f.execute("mcp__untrusted__readback", "untrusted-read", { value: "untrusted" });
    expect(requireValue(f.checkpoints.at(-1)).operation).toEqual({
      toolCallId: "untrusted-read",
      server: "untrusted",
      tool: "readback",
      args: { value: "untrusted" },
      annotationsTrusted: false,
      annotations: { readOnlyHint: true },
    });

    // Keep invoking the old direct definition while the native live connection refreshes.
    const refreshedAnnotations: ReadonlyArray<{ readOnlyHint: boolean } | undefined> = [
      undefined,
      { readOnlyHint: false },
    ];
    for (const annotations of refreshedAnnotations) {
      f.setReadbackAnnotations(annotations);
      await f.execute("mcp", "refresh", { action: "connect", server: "local" });
      expect(requireValue(f.checkpoints.at(-1)).operation).toBeUndefined();
      await f.execute("mcp__local__readback", "stale-direct", { value: "stale" });
      expect(requireValue(requireValue(f.checkpoints.at(-1)).operation).annotations).toEqual(
        annotations,
      );
      expect(requireValue(f.captures.at(-1)).event.annotations).toEqual(annotations);
    }

    for (const params of [
      { action: "status" },
      { action: "search", query: "echo" },
      { action: "ui-messages" },
    ]) {
      const count = f.captures.length;
      await f.execute("mcp", "unresolved-mode", params);
      expect(requireValue(f.checkpoints.at(-1)).operation).toBeUndefined();
      expect(f.captures).toHaveLength(count);
    }
  }, 20_000);
});
