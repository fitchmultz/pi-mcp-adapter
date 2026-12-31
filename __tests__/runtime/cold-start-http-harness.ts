import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { onTestFinished } from "vitest";
import { SUBSCRIPTION_ID_META_KEY } from "@modelcontextprotocol/client";
import {
  JSONRPCRequestSchema,
  SubscriptionsListenRequestSchema,
  type ServerCapabilitiesSchema,
} from "@modelcontextprotocol/core";
import type { z } from "zod";
import { McpServerManager } from "../../server-manager.ts";
import { MachineHttpServer, machineJson, readMachineBody } from "../fixtures/oauth-machine-wire.ts";

export interface HttpHarnessOptions {
  readonly capabilities?: z.infer<typeof ServerCapabilitiesSchema>;
  readonly failResourcesList?: boolean;
  readonly failFirstListen?: boolean;
  readonly dropFirstListenImmediately?: boolean;
  readonly toolsListDelayMs?: number;
  readonly onList?: (send: () => void) => void;
  readonly ttlMs?: number;
  readonly catalog?: { version?: string; required?: string; fail?: boolean; scope?: string };
  readonly skills?: {
    readonly list: () => readonly unknown[];
    readonly read: (uri: string) => string | undefined;
  };
}

export interface HttpTestHarness {
  readonly url: string;
  readonly methods: string[];
  mode: "modern" | "legacy";
  toolNames: string[];
  resourceNames: string[];
  templateNames: string[];
  promptNames: string[];
  failResourcesList: boolean;
  readonly capabilities: z.infer<typeof ServerCapabilitiesSchema>;
  readonly subscriptionCount: () => number;
  readonly notifyToolsListChanged: () => void;
  readonly notifyResourcesListChanged: () => void;
  readonly notifyPromptsListChanged: () => void;
  readonly dropSubscriptionAbruptly: () => void;
  readonly closeSubscriptionGracefully: () => void;
  readonly close: () => Promise<void>;
}

export interface ManagedHttpHarness {
  readonly harness: HttpTestHarness;
  readonly manager: McpServerManager;
}

function respondToSkillsRead(
  body: z.infer<typeof JSONRPCRequestSchema>,
  response: ServerResponse,
  mode: "modern" | "legacy",
  skills: { readonly read: (uri: string) => string | undefined } | undefined,
): boolean {
  if (body.method !== "resources/read" || !skills) {
    return false;
  }
  const rawParams: unknown = body.params;
  if (
    typeof rawParams !== "object" ||
    rawParams === null ||
    !("uri" in rawParams) ||
    typeof rawParams.uri !== "string"
  ) {
    return false;
  }
  const text = skills.read(rawParams.uri);
  if (text === undefined) {
    return false;
  }
  machineJson(response, {
    jsonrpc: "2.0",
    id: body.id,
    result: {
      ...(mode === "modern" ? { resultType: "complete", ttlMs: 0, cacheScope: "private" } : {}),
      contents: [{ uri: rawParams.uri, text }],
    },
  });
  return true;
}

export async function createHttpHarness(options?: HttpHarnessOptions): Promise<HttpTestHarness> {
  const methods: string[] = [];
  let mode: "modern" | "legacy" = "modern";
  let toolNames = ["initial_tool"];
  let resourceNames: string[] = [];
  let templateNames: string[] = [];
  let promptNames: string[] = [];
  let failResourcesList = options?.failResourcesList === true;
  let failRemainingListen = options?.failFirstListen === true ? 1 : 0;
  const dropFirstListenImmediately = options?.dropFirstListenImmediately === true;
  const toolsListDelayMs = options?.toolsListDelayMs ?? 0;
  const sendList =
    options?.onList ??
    ((send: () => void) => {
      if (toolsListDelayMs > 0) {
        setTimeout(send, toolsListDelayMs);
      } else {
        send();
      }
    });
  const catalog = options?.catalog ?? {};
  const capabilities: z.infer<typeof ServerCapabilitiesSchema> = options?.capabilities ?? {
    tools: { listChanged: true },
    resources: {},
    prompts: {},
  };
  let activeStream: ServerResponse | undefined;
  let activeSubId: string | number | undefined;
  let subscriptions = 0;
  let droppedFirstListen = false;
  let legacyInitialized = false;

  function buildResult(method: string): Record<string, unknown> {
    const complete =
      mode === "modern" ? { resultType: "complete", ttlMs: 1000, cacheScope: "private" } : {};
    switch (method) {
      case "tools/list":
        return {
          ...complete,
          ...(mode === "modern"
            ? { ttlMs: options?.ttlMs ?? 1000, cacheScope: catalog.scope ?? "private" }
            : {}),
          _meta: { "example.org/catalogVersion": catalog.version },
          tools: toolNames.map((name) => ({
            name,
            inputSchema: {
              type: "object",
              ...(catalog.required !== undefined ? { required: [catalog.required] } : {}),
            },
          })),
        };
      case "resources/list":
        return {
          ...complete,
          resources: resourceNames.map((name) => ({ name, uri: `docs://${name}` })),
        };
      case "resources/templates/list":
        return {
          ...complete,
          resourceTemplates: templateNames.map((name) => ({
            name,
            uriTemplate: `docs://${name}/{id}`,
          })),
        };
      case "prompts/list":
        return { ...complete, prompts: promptNames.map((name) => ({ name })) };
      case "skills/list":
        return { ...complete, skills: options?.skills?.list() ?? [] };
      default:
        return {
          ...(mode === "modern" ? { resultType: "complete" } : {}),
          _meta: { catalogVersion: catalog.version },
          content: [{ type: "text", text: "ok" }],
        };
    }
  }

  function respondToRequest(
    body: z.infer<typeof JSONRPCRequestSchema>,
    response: ServerResponse,
  ): void {
    if (body.method === "server/discover") {
      machineJson(
        response,
        mode === "legacy"
          ? { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } }
          : {
              jsonrpc: "2.0",
              id: body.id,
              result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities },
            },
      );
      return;
    }
    if (body.method === "initialize") {
      legacyInitialized = false;
      machineJson(response, {
        jsonrpc: "2.0",
        id: body.id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities,
          serverInfo: { name: "harness", version: "1.0.0" },
        },
      });
      return;
    }
    if (mode === "legacy" && !legacyInitialized) {
      machineJson(
        response,
        { jsonrpc: "2.0", id: body.id, error: { code: -32600, message: "Server not initialized" } },
        400,
      );
      return;
    }
    if (body.method === "subscriptions/listen") {
      const sub = SubscriptionsListenRequestSchema.parse(body);
      subscriptions++;
      if (failRemainingListen > 0) {
        failRemainingListen--;
        response.writeHead(503).end();
        return;
      }
      activeStream = response;
      activeSubId = body.id;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/subscriptions/acknowledged",
          params: {
            notifications: sub.params.notifications,
            _meta: { [SUBSCRIPTION_ID_META_KEY]: body.id },
          },
        })}\n\n`,
      );
      return;
    }
    if (body.method === "tools/list") {
      if (catalog.fail === true) {
        machineJson(response, {
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32603, message: "temporarily unavailable" },
        });
        return;
      }
      if (dropFirstListenImmediately && !droppedFirstListen && activeStream) {
        droppedFirstListen = true;
        const stream = activeStream;
        activeStream = undefined;
        stream.destroy();
      }
      const result = buildResult(body.method);
      sendList(() => machineJson(response, { jsonrpc: "2.0", id: body.id, result }));
      return;
    }
    if (body.method === "resources/list" && failResourcesList) {
      machineJson(response, {
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32603, message: "resources temporarily unavailable" },
      });
      return;
    }
    if (respondToSkillsRead(body, response, mode, options?.skills)) {
      return;
    }
    machineJson(response, { jsonrpc: "2.0", id: body.id, result: buildResult(body.method) });
  }

  const server = new MachineHttpServer(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const raw: unknown = JSON.parse(await readMachineBody(request));
    if (typeof raw === "object" && raw !== null && !("id" in raw)) {
      if ("method" in raw && raw.method === "notifications/initialized") {
        methods.push("notifications/initialized");
        legacyInitialized = true;
      }
      response.writeHead(202).end();
      return;
    }
    const body = JSONRPCRequestSchema.parse(raw);
    methods.push(body.method);
    respondToRequest(body, response);
  });

  const origin = await server.listen();
  const notifyCatalog = (method: string) => {
    assert.ok(activeStream && activeSubId !== undefined, "Expected active subscription stream");
    activeStream.write(
      `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        method,
        params: { _meta: { [SUBSCRIPTION_ID_META_KEY]: activeSubId } },
      })}\n\n`,
    );
  };
  return {
    url: `${origin}/mcp`,
    methods,
    get mode() {
      return mode;
    },
    set mode(next) {
      mode = next;
      legacyInitialized = false;
    },
    get toolNames() {
      return toolNames;
    },
    set toolNames(next) {
      toolNames = next;
    },
    get resourceNames() {
      return resourceNames;
    },
    set resourceNames(next) {
      resourceNames = next;
    },
    get templateNames() {
      return templateNames;
    },
    set templateNames(next) {
      templateNames = next;
    },
    get promptNames() {
      return promptNames;
    },
    set promptNames(next) {
      promptNames = next;
    },
    get failResourcesList() {
      return failResourcesList;
    },
    set failResourcesList(next) {
      failResourcesList = next;
    },
    capabilities,
    subscriptionCount: () => subscriptions,
    notifyToolsListChanged: () => notifyCatalog("notifications/tools/list_changed"),
    notifyResourcesListChanged: () => notifyCatalog("notifications/resources/list_changed"),
    notifyPromptsListChanged: () => notifyCatalog("notifications/prompts/list_changed"),
    dropSubscriptionAbruptly: () => {
      assert.ok(activeStream, "Expected active subscription stream");
      const current = activeStream;
      activeStream = undefined;
      current.destroy();
    },
    closeSubscriptionGracefully: () => {
      assert.ok(activeStream && activeSubId !== undefined, "Expected active subscription stream");
      const current = activeStream;
      const id = activeSubId;
      activeStream = undefined;
      current.end(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: {} })}\n\n`,
      );
    },
    close: async () => {
      activeStream?.destroy();
      await server.close();
    },
  };
}

export async function openHttpHarness(options?: HttpHarnessOptions): Promise<HttpTestHarness> {
  const harness = await createHttpHarness(options);
  onTestFinished(() => harness.close());
  return harness;
}

export async function openManagedHarness(
  options?: HttpHarnessOptions,
): Promise<ManagedHttpHarness> {
  const harness = await openHttpHarness(options);
  const manager = new McpServerManager();
  onTestFinished(() => manager.closeAll());
  return { harness, manager };
}
