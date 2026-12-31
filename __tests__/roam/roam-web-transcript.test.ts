import assert from "node:assert/strict";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import type { CardCall, ToolCall } from "@earendil-works/pi-roam/v1/web/transcript";
import { describe, expect, it } from "vitest";
import { messages } from "../../roam/messages.ts";
import { toolCards } from "../../roam/tool-cards.ts";

const session = ids.session("session");

const actions = [
  ["status", "read", "Checked MCP servers", "Checking MCP servers", "Check MCP servers", undefined],
  ["search", "search", "Searched MCP tools", "Searching MCP tools", "Search MCP tools", "invoices"],
  ["list", "read", "Listed MCP tools", "Listing MCP tools", "List MCP tools", "Work"],
  [
    "instructions",
    "read",
    "Read MCP server instructions",
    "Reading MCP server instructions",
    "Read MCP server instructions",
    "Work",
  ],
  [
    "ui-messages",
    "read",
    "Read MCP app messages",
    "Reading MCP app messages",
    "Read MCP app messages",
    undefined,
  ],
  [
    "describe",
    "read",
    "Described MCP tool",
    "Describing MCP tool",
    "Describe MCP tool",
    "Work/find",
  ],
  ["call", "tool", "Called MCP tool", "Calling MCP tool", "Call MCP tool", "Work/find"],
  ["read-result", "read", "Read MCP result", "Reading MCP result", "Read MCP result", "result.txt"],
  [
    "read-resource",
    "read",
    "Read MCP resource",
    "Reading MCP resource",
    "Read MCP resource",
    "doc://invoice",
  ],
  [
    "list-resources",
    "read",
    "Listed MCP resources",
    "Listing MCP resources",
    "List MCP resources",
    "Work",
  ],
  ["list-prompts", "read", "Listed MCP prompts", "Listing MCP prompts", "List MCP prompts", "Work"],
  ["get-prompt", "read", "Read MCP prompt", "Reading MCP prompt", "Read MCP prompt", "Work/review"],
  [
    "connect",
    "command",
    "Connected MCP server",
    "Connecting MCP server",
    "Connect MCP server",
    "Work",
  ],
  [
    "reconnect",
    "command",
    "Connected MCP server",
    "Connecting MCP server",
    "Connect MCP server",
    "Work",
  ],
  [
    "auth-start",
    "tool",
    "Started MCP sign-in",
    "Signing in to MCP server",
    "Start MCP sign-in",
    "Work",
  ],
  [
    "auth-complete",
    "tool",
    "Signed in to MCP server",
    "Signing in to MCP server",
    "Sign in to MCP server",
    "Work",
  ],
  [
    "mcp_list_resources",
    "read",
    "Listed MCP resources",
    "Listing MCP resources",
    "List MCP resources",
    "Work",
  ],
  [
    "mcp_list_resource_templates",
    "read",
    "Listed MCP resource templates",
    "Listing MCP resource templates",
    "List MCP resource templates",
    "Work",
  ],
  [
    "mcp_read_resource",
    "read",
    "Read MCP resource",
    "Reading MCP resource",
    "Read MCP resource",
    "doc://invoice",
  ],
] as const;

function cardCall(name: string, action: string): CardCall {
  return {
    name,
    session,
    status: "done",
    args: {
      kind: "object",
      value: {
        action,
        server: "Work",
        tool: "find",
        uri: "doc://invoice",
        ref: "result.txt",
        query: "invoices",
        prompt: "review",
      },
    },
  };
}

function toolCall(name: string, action: string): ToolCall {
  return {
    ...cardCall(name, action),
    toolCall: "step",
    diagnostics: [],
    images: [],
    output: "{}",
  };
}

function cardForAction(action: string): {
  readonly name: string;
  readonly card: (typeof toolCards)[keyof typeof toolCards];
} {
  if (action === "mcp_list_resources") {
    return { name: action, card: toolCards.mcp_list_resources };
  }
  if (action === "mcp_list_resource_templates") {
    return { name: action, card: toolCards.mcp_list_resource_templates };
  }
  if (action === "mcp_read_resource") {
    return { name: action, card: toolCards.mcp_read_resource };
  }
  return { name: "mcp", card: toolCards.mcp };
}

describe("MCP transcript", () => {
  it("leaves pi.mcp's cards unclaimed and labels failed adapter reads", () => {
    expect(Object.hasOwn(toolCards, "pi.mcp")).toBe(false);
    const failure = toolCards.mcp_read_resource.failure?.({
      ...toolCall("mcp_read_resource", "read"),
      status: "error",
    });
    assert(failure);
    expect(messages.render(failure)).toBe("Couldn't read MCP resource");
  });

  it.each(actions)("labels %s in every state", (action, kind, past, present, neutral, object) => {
    const { name, card } = cardForAction(action);
    const call = toolCall(name, action);
    const done = card.describe?.(call);
    const running = card.running?.({ ...call, status: "running" });
    const parked = card.describe?.({ ...call, status: "parked" });
    const failed = card.describe?.({ ...call, status: "error" });
    const interrupted = card.describe?.({ ...call, status: "interrupted" });
    const cancelled = card.describe?.({ ...call, status: "cancelled" });
    assert(done);
    assert(running);
    assert(parked);
    assert(failed);
    assert(interrupted);
    assert(cancelled);
    expect(messages.render(done.verb)).toBe(past);
    expect(messages.render(running.verb)).toBe(present);
    expect(messages.render(parked.verb)).toBe(present);
    for (const label of [failed, interrupted, cancelled]) {
      expect(messages.render(label.verb)).toBe(neutral);
    }
    for (const label of [done, running, parked, failed, interrupted, cancelled]) {
      expect(label.kind).toBe(kind);
      expect(label.object).toBe(object);
    }
    expect(card.failure?.({ ...call, status: "interrupted" })).toBeUndefined();
    expect(card.failure?.({ ...call, status: "cancelled" })).toBeUndefined();
  });

  it.each([
    ["list", "Couldn't list MCP tools"],
    ["instructions", "Couldn't read MCP server instructions"],
    ["ui-messages", "Couldn't read MCP app messages"],
    ["read-result", "Couldn't read saved MCP result"],
  ])("R09-11 labels %s failures specifically", (action, expected) => {
    const failure = toolCards.mcp.failure?.({ ...toolCall("mcp", action), status: "error" });
    assert(failure);
    expect(messages.render(failure)).toBe(expected);
  });

  it.each([
    { mode: "auth-start", server: "Work", authorizationUrl: "" },
    { mode: "auth-start", server: "Work", authenticated: true },
  ])("describes completed noninteractive auth-start from details: %j", (details) => {
    const call = cardCall("mcp", "auth-start");
    const line = toolCards.mcp.describe?.(call);
    assert(line);
    expect(messages.render(line.verb)).toBe("Started MCP sign-in");
    const description = toolCards.mcp.description?.({
      ...toolCall("mcp", "auth-start"),
      details,
    });
    assert(description !== undefined && typeof description !== "string");
    expect(messages.render(description)).toBe("Signed in to MCP server");
  });

  it("labels an interactive auth-start with the server while the provider is pending", () => {
    const started = {
      ...toolCall("mcp", "auth-start"),
      details: {
        mode: "auth-start",
        server: "Work",
        authorizationUrl: "https://login.example/authorize",
      },
    };
    expect(toolCards.mcp.description?.(started)).toBe("Work");
  });

  it("normalizes listing aliases and shows the saved-result filename", () => {
    const resources = toolCards.mcp.describe?.(toolCall("mcp", "resources"));
    const prompts = toolCards.mcp.describe?.(toolCall("mcp", "prompts"));
    assert(resources && prompts);
    expect(messages.render(resources.verb)).toBe("Listed MCP resources");
    expect(resources).toMatchObject({ kind: "read", object: "Work" });
    expect(messages.render(prompts.verb)).toBe("Listed MCP prompts");
    expect(prompts).toMatchObject({ kind: "read", object: "Work" });
    const readResult = toolCards.mcp.describe?.({
      ...toolCall("mcp", "read-result"),
      args: {
        kind: "object",
        value: {
          action: "read-result",
          ref: "/worker/mcp-outputs/session/mcp-result-1.txt",
        },
      },
    });
    assert(readResult);
    expect(readResult.object).toBe("mcp-result-1.txt");
  });

  it("leaves error and interrupted descriptions to the host and labels cancelled calls", () => {
    const call = toolCall("mcp", "call");
    for (const status of ["error", "interrupted"] as const) {
      expect(toolCards.mcp.description?.({ ...call, status })).toBeUndefined();
    }
    const cancelled = toolCards.mcp.description?.({ ...call, status: "cancelled" });
    assert(cancelled !== undefined && typeof cancelled !== "string");
    expect(messages.render(cancelled)).toBe("Cancelled");
  });

  it("keeps raw response text, incomplete calls, and arguments out of headers", () => {
    const call = toolCall("mcp", "status");
    const result = toolCards.mcp.description?.({
      ...call,
      details: { mode: "status", connectedCount: 1, totalTools: 5 },
    });
    assert(result !== undefined && typeof result !== "string");
    expect(messages.render(result)).toBe("1 connected · 5 tools");
    const cut = toolCards.mcp.describe?.({
      ...call,
      args: { kind: "cut", text: '{"action":"auth-complete"' },
    });
    assert(cut);
    expect(cut.object).toBeUndefined();
    expect(messages.render(cut.verb)).toBe("Called MCP tool");
  });
});
