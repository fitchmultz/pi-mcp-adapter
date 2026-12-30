import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const startLogFile = process.env["MCP_START_LOG_FILE"];
if (startLogFile !== undefined && startLogFile !== "") {
  appendFileSync(startLogFile, `${process.pid}\n`);
}

// A minimal MCP server that advertises tools only — no `resources`, no
// `prompts`. Used by resources-capability.test.ts to check that the adapter
// skips resources/list instead of asking a server that cannot answer.
const server = new McpServer({ name: "tools-only-server", version: "1.0.0" });
server.server.registerCapabilities({ tools: {} });

server.server.setRequestHandler("tools/list", async () => ({
  tools: [{ name: "noop", inputSchema: { type: "object", properties: {} } }],
}));

server.server.setRequestHandler("tools/call", async () => ({
  content: [{ type: "text", text: "ok" }],
}));

const transport = new StdioServerTransport();
await server.connect(transport);
