import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

// A minimal MCP server that advertises the `prompts` capability and returns
// deterministic content, used by prompts-sdk-integration.test.ts to exercise
// the adapter's prompts pipeline against real SDK dispatch.
const server = new McpServer({ name: "prompts-integration-server", version: "1.0.0" });
server.server.registerCapabilities({ tools: {}, resources: {}, prompts: { listChanged: false } });

server.server.setRequestHandler("tools/list", async () => ({
  tools: [{ name: "noop", inputSchema: { type: "object", properties: {} } }],
}));

server.server.setRequestHandler("resources/list", async () => ({ resources: [] }));

server.server.setRequestHandler("tools/call", async () => ({
  content: [{ type: "text", text: "ok" }],
}));

server.server.setRequestHandler("prompts/list", async () => {
  if (process.env["MCP_TEST_PROMPTS_LIST_FAILURE"] === "1") {
    throw new Error("Prompt discovery unavailable");
  }
  return {
    prompts: [
      {
        name: "brief",
        description: "Daily brief on a topic",
        arguments: [
          { name: "topic", description: "Topic to summarize", required: true },
          { name: "date", description: "Optional ISO date", required: false },
        ],
      },
      {
        name: "haiku",
        description: "Compose a haiku",
        arguments: [],
      },
    ],
  };
});

server.server.setRequestHandler("prompts/get", async (request) => {
  const { name, arguments: args = {} } = request.params;
  if (name === "brief") {
    const topic = typeof args["topic"] === "string" ? args["topic"] : "(missing)";
    if (topic === "server-error") {
      throw new Error("Prompt backend unavailable");
    }
    const holdMarker = process.env["MCP_TEST_PROMPTS_HOLD_MARKER"];
    const holdRelease = process.env["MCP_TEST_PROMPTS_HOLD_RELEASE"];
    if (topic === "wait" && holdMarker !== undefined && holdRelease !== undefined) {
      writeFileSync(holdMarker, "started");
      while (!existsSync(holdRelease)) {
        await delay(10);
      }
    }
    const date = typeof args["date"] === "string" ? args["date"] : "today";
    return {
      description: "Daily brief",
      messages: [
        {
          role: "user",
          content: { type: "text", text: `Give me the brief on ${topic} for ${date}.` },
        },
      ],
    };
  }
  if (name === "haiku") {
    return {
      description: "Haiku",
      messages: [
        { role: "user", content: { type: "text", text: "Write a haiku about MCP." } },
        { role: "assistant", content: { type: "text", text: "Bridges of context…" } },
      ],
    };
  }
  throw new Error(`Unknown prompt: ${name}`);
});

const transport = new StdioServerTransport();
await server.connect(transport);
