import { expect, describe, it, onTestFinished, vi } from "vitest";
import { Value } from "typebox/value";
import { parseToolCallArguments, validateToolArguments } from "@earendil-works/pi-ai";
import { asObjectRecord } from "../mcp-output-values.ts";
import {
  GATEWAY_PROMPT_SNIPPET,
  buildProxyDescription,
  gatewayParameters,
  prepareGatewayArguments,
  parseGatewayArguments,
} from "../gateway-arguments.ts";
import type { McpAdapterHost } from "../host-contract.ts";
import { executeGateway } from "../host-gateway.ts";
import { executeCall } from "../proxy-call.ts";
import { validateGatewayCallArguments } from "../proxy-call-validate.ts";
import type { McpExtensionState } from "../state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";

const callSchema = { type: "object" as const, properties: { query: { type: "string" } } };

async function gateway(state: McpExtensionState) {
  const host = await createTestExtensionContext();
  onTestFinished(() => host.dispose());
  const adapter: McpAdapterHost = {
    state,
    owner: state.owner,
    initPromise: null,
    config: state.config,
    configPath: undefined,
    programmaticConfig: true,
    directToolsFrozen: false,
    syncToolSurface: vi.fn<() => void>(),
    applyDirectToolConfigChanges: () => undefined,
    setServerDisabled: async () => ({ applied: false }),
    syncWorkingDirectory: vi.fn<McpAdapterHost["syncWorkingDirectory"]>(async (ctx) => ctx),
    ensureCommandState: async () => state,
    getToolState: async () => state,
  };
  return {
    adapter,
    run: (params: Record<string, unknown>) =>
      executeGateway(host.api, adapter, {}, [
        "gateway-args",
        params,
        undefined,
        undefined,
        host.runner.createToolContext("gateway-args", undefined),
      ]),
  };
}

describe("gateway description and schema", () => {
  it("documents every gateway action concisely without redundant server lists", () => {
    const description = buildProxyDescription();
    expect(description).not.toContain("Configured servers:");
    expect(GATEWAY_PROMPT_SNIPPET).toContain("MCP server operations");
    const actionEnum = asObjectRecord(gatewayParameters.properties.action)?.["enum"];
    expect(Array.isArray(actionEnum) && actionEnum.length).toBe(15);
    for (const action of Array.isArray(actionEnum) ? actionEnum : []) {
      expect(description).toContain(String(action));
    }
  });

  it("advertises a flat action schema without redundant allOf and accepts valid shapes", () => {
    expect(gatewayParameters).not.toHaveProperty("allOf");
    for (const valid of [
      { action: "status" },
      { action: "call", tool: "demo", args: {} },
      { action: "prompts" },
      { action: "prompts", server: "demo", limit: 10 },
      { action: "get-prompt", server: "demo", prompt: "brief", args: { topic: "mcp" } },
      { action: "read-result", ref: "saved", limit: 2000 },
    ]) {
      expect(Value.Check(gatewayParameters, valid), JSON.stringify(valid)).toBe(true);
    }
    expect(Value.Check(gatewayParameters, { search: "old" })).toBe(false);
    expect(Value.Check(gatewayParameters, { action: "status", unknownField: true })).toBe(false);

    expect(
      parseGatewayArguments({ action: "call", tool: "demo", format: "structured" }).format,
    ).toBe("structured");
    expect(
      parseGatewayArguments({ action: "read-result", ref: "saved", format: "structured" }).format,
    ).toBe("structured");
    expect(
      parseGatewayArguments({
        action: "read-result",
        ref: "saved",
        format: "structured",
        readAll: true,
      }).readAll,
    ).toBe(true);
    expect(
      parseGatewayArguments({
        action: "read-result",
        ref: "saved",
        readAll: false,
        offset: 0,
        limit: 100,
      }).readAll,
    ).toBe(false);
    expect(parseGatewayArguments({ action: "read-result", ref: "saved", limit: 2000 }).limit).toBe(
      2000,
    );
  });

  it.each<[Record<string, unknown>, string]>([
    [{ action: "call" }, "call requires tool"],
    [{ action: "read-resource", server: "demo" }, "read-resource requires uri"],
    [{ action: "list" }, "list requires server"],
    [{ action: "search" }, "search requires query"],
    [{ action: "describe" }, "describe requires tool"],
    [{ action: "connect" }, "connect requires server"],
    [{ action: "instructions" }, "instructions requires server"],
    [{ action: "resources" }, "resources requires server"],
    [{ action: "get-prompt", server: "demo" }, "get-prompt requires prompt"],
    [{ action: "get-prompt", prompt: "brief" }, "get-prompt requires server"],
    [{ action: "read-result" }, "read-result requires ref"],
    [{ action: "auth-start" }, "auth-start requires server"],
    [{ action: "auth-complete" }, "auth-complete requires server"],
    [{ action: "list", server: "demo", limit: 101 }, "list limit must be at most 100"],
    [{ action: "search", query: "q", limit: 101 }, "search limit must be at most 100"],
    [{ action: "connect", server: "demo", limit: 101 }, "connect limit must be at most 100"],
    [{ action: "resources", server: "demo", limit: 101 }, "resources limit must be at most 100"],
    [{ action: "prompts", limit: 101 }, "prompts limit must be at most 100"],
    [
      { action: "status", format: "structured" },
      'format is only supported for "call" and "read-result" actions',
    ],
    [
      { action: "read-result", ref: "saved", readAll: true },
      'readAll requires format: "structured"',
    ],
    [
      { action: "call", tool: "demo", format: "structured", readAll: true },
      'readAll is only supported for the "read-result" action',
    ],
    [
      { action: "read-result", ref: "saved", format: "structured", readAll: true, offset: 0 },
      "readAll cannot be combined with offset or limit",
    ],
    [
      { action: "read-result", ref: "saved", format: "structured", readAll: true, limit: 100 },
      "readAll cannot be combined with offset or limit",
    ],
  ])("enforces cross-field rule on %j", (input, message) => {
    expect(() => prepareGatewayArguments(input)).toThrow(message);
    expect(() => parseGatewayArguments(input)).toThrow(message);
  });

  it("prepares explicit actions, parses JSON-string args, strips null args, and rejects unknown actions", () => {
    for (const [input, message] of [
      [{}, "Unknown MCP action: undefined"],
      [{ search: "issues", server: "demo" }, "Unknown MCP action: undefined"],
      [{ describe: "demo_find" }, "Unknown MCP action: undefined"],
      [{ connect: "demo" }, "Unknown MCP action: undefined"],
      [{ action: 5 }, "Unknown MCP action: 5"],
      [{ action: "missing" }, "Unknown MCP action: missing"],
      [{ action: "call", tool: "demo", args: "[]" }, "JSON object"],
      [{ action: "call", tool: "demo", args: "null" }, "JSON object"],
    ] as const) {
      expect(() => prepareGatewayArguments(input), JSON.stringify(input)).toThrow(message);
    }

    expect(
      prepareGatewayArguments({ action: "call", tool: "demo_find", args: '{"query":"q"}' }),
    ).toEqual({ action: "call", tool: "demo_find", args: { query: "q" } });
    expect(
      prepareGatewayArguments({
        action: "get-prompt",
        server: "demo",
        prompt: "brief",
        args: '{"topic":"mcp"}',
      }),
    ).toEqual({ action: "get-prompt", server: "demo", prompt: "brief", args: { topic: "mcp" } });
    expect(prepareGatewayArguments({ action: "search", query: "issues", args: null })).toEqual({
      action: "search",
      query: "issues",
    });
    expect(
      parseGatewayArguments(
        prepareGatewayArguments({ action: "list", server: "demo", args: null }),
      ),
    ).toEqual({ action: "list", server: "demo" });
    expect(
      prepareGatewayArguments({ action: "call", tool: "demo", args: { filter: null } }),
    ).toEqual({ action: "call", tool: "demo", args: { filter: null } });
  });

  it("preserves native schema coercion after gateway preparation", () => {
    const tool = { name: "mcp", description: "MCP gateway", parameters: gatewayParameters };
    const prepared = prepareGatewayArguments({
      action: "status",
      limit: "5",
      offset: "0",
      includeSchemas: "true",
      fields: "id",
      path: null,
      args: null,
    });
    const validated: unknown = validateToolArguments(tool, {
      type: "toolCall",
      id: "coercion",
      name: "mcp",
      ...parseToolCallArguments(JSON.stringify(prepared)),
    });
    expect(parseGatewayArguments(validated)).toEqual({
      action: "status",
      limit: 5,
      offset: 0,
      includeSchemas: true,
      fields: ["id"],
    });

    const coercedLimit: unknown = validateToolArguments(tool, {
      type: "toolCall",
      id: "coercion-limit",
      name: "mcp",
      ...parseToolCallArguments(
        JSON.stringify(prepareGatewayArguments({ action: "list", server: "demo", limit: "101" })),
      ),
    });
    expect(() => parseGatewayArguments(coercedLimit)).toThrow("list limit must be at most 100");
    expect(() => {
      validateToolArguments(tool, {
        type: "toolCall",
        id: "invalid",
        name: "mcp",
        ...parseToolCallArguments(
          JSON.stringify(prepareGatewayArguments({ action: "status", limit: "invalid" })),
        ),
      });
    }).toThrow('Validation failed for tool "mcp"');
  });
});

describe("validateGatewayCallArguments", () => {
  it("rejects cyclic objects and arrays while accepting shared DAG references", () => {
    const array: unknown[] = [];
    const object = { array };
    array.push(object);
    expect(validateGatewayCallArguments("tool", callSchema, object)).toEqual({
      ok: false,
      message: "Invalid arguments: circular reference is not JSON-serializable",
    });
    const shared = { value: true };
    expect(
      validateGatewayCallArguments("tool", callSchema, { left: shared, right: [shared] }),
    ).toEqual({
      ok: true,
      args: { left: { value: true }, right: [{ value: true }] },
    });
  });

  it.each([
    ["NaN", NaN],
    ["positive infinity", Infinity],
    ["negative infinity", -Infinity],
    ["Date", new Date(0)],
    ["Map", new Map()],
    ["Set", new Set()],
    ["typed array", new Uint8Array(1)],
    ["bigint", 1n],
    ["function", () => undefined],
    ["symbol", Symbol("input")],
    ["undefined array entry", [undefined]],
    ["function array entry", [() => undefined]],
  ] as const)("rejects non-JSON %s instead of rewriting or dropping it", (_label, value) => {
    expect(validateGatewayCallArguments("tool", callSchema, { value })).toMatchObject({
      ok: false,
      message: /JSON/,
    });
  });

  it("preserves null-prototype arguments omitting undefined keys and rejects non-plain prototypes", () => {
    const args = { query: "q", omitted: undefined };
    Object.setPrototypeOf(args, null);
    expect(validateGatewayCallArguments("tool", callSchema, args)).toEqual({
      ok: true,
      args: { query: "q" },
    });
    const nonPlain = {};
    Object.setPrototypeOf(nonPlain, Date.prototype);
    expect(validateGatewayCallArguments("tool", callSchema, nonPlain)).toMatchObject({
      ok: false,
      message: /JSON/,
    });
  });
});

describe("gateway pre-validation and call argument errors", () => {
  it.each<[Record<string, unknown>, string]>([
    [{ action: "list", server: " \t" }, "list requires server"],
    [{ action: "connect", server: " \t" }, "connect requires server"],
    [{ action: "describe", tool: " \t" }, "describe requires tool"],
    [{ action: "call", tool: " \t" }, "call requires tool"],
    [{ action: "get-prompt", server: "demo", prompt: " \t" }, "get-prompt requires prompt"],
    [{ action: "read-resource", server: "demo", uri: " \t" }, "read-resource requires uri"],
    [{ action: "read-result", ref: " \t" }, "read-result requires ref"],
    [
      { action: "read-result", ref: "saved", offset: Number.MAX_SAFE_INTEGER + 1 },
      "offset must be a safe integer",
    ],
    [
      { action: "read-result", ref: "saved", limit: Number.MAX_SAFE_INTEGER + 1 },
      "limit must be a safe integer",
    ],
  ])(
    "rejects invalid gateway arguments %j before preparing gateway state",
    async (params, message) => {
      const { adapter, run } = await gateway(createTestState());
      await expect(run(params)).rejects.toThrow(message);
      expect(adapter.syncWorkingDirectory).not.toHaveBeenCalled();
    },
  );

  it("retains whitespace queries as unfiltered searches", async () => {
    const { run } = await gateway(createTestState());
    await expect(run({ action: "search", query: " \t" })).resolves.toMatchObject({
      details: { mode: "search" },
    });
  });

  it.each([
    ["call request", { toolName: " " }],
    ["argument container", { toolName: "echo", args: [] }],
  ] as const)("marks an invalid %s as an error", async (_label, request) => {
    expect(await executeCall(createTestState(), request)).toMatchObject({
      isError: true,
      details: { error: "invalid_arguments" },
    });
  });
});
