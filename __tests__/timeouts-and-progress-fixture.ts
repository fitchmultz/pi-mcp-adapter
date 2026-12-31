import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { onTestFinished } from "vitest";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { MachineHttpServer, machineJson, readMachineBody } from "./fixtures/oauth-machine-wire.ts";

export { machineJson as sendJson };

const wireBodySchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z
    .object({
      name: z.string().optional(),
      uri: z.string().optional(),
      _meta: z
        .object({
          progressToken: z.union([z.string(), z.number()]).optional(),
        })
        .optional(),
      inputResponses: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});

type WireRequest = z.infer<typeof wireBodySchema>;

export function writeSseEvent(res: ServerResponse, message: unknown): void {
  res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
}

export function updateTexts(updates: Array<AgentToolResult<Record<string, unknown>>>): string[] {
  return updates.map((entry) => {
    const first = entry.content[0];
    assert(first?.type === "text");
    return first.text;
  });
}

export async function startModernServer(
  onRequest: (
    req: IncomingMessage,
    res: ServerResponse,
    body: WireRequest,
  ) => Promise<boolean> | boolean,
): Promise<{ url: string }> {
  const server = new MachineHttpServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(req.method === "DELETE" ? 200 : 405).end();
      return;
    }
    const raw = await readMachineBody(req);
    const body = wireBodySchema.parse(raw.length === 0 ? {} : JSON.parse(raw));
    if (await onRequest(req, res, body)) {
      return;
    }
    if (body.method === "server/discover") {
      machineJson(res, {
        jsonrpc: "2.0",
        id: body.id,
        result: {
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {}, resources: {} },
          _meta: {
            "io.modelcontextprotocol/serverInfo": {
              name: "timeout-progress-fixture",
              version: "1.0.0",
            },
          },
        },
      });
      return;
    }
    if (body.method === "tools/list") {
      machineJson(res, {
        jsonrpc: "2.0",
        id: body.id,
        result: {
          resultType: "complete",
          ttlMs: 60_000,
          cacheScope: "private",
          tools: [
            {
              name: "slow_work",
              description: "Long tool with progress",
              inputSchema: { type: "object" },
              annotations: { readOnlyHint: true },
            },
            {
              name: "mutate_and_hang",
              description: "Mutating tool that stalls",
              inputSchema: { type: "object" },
            },
          ],
        },
      });
      return;
    }
    if (body.method === "resources/list") {
      machineJson(res, {
        jsonrpc: "2.0",
        id: body.id,
        result: {
          resultType: "complete",
          ttlMs: 60_000,
          cacheScope: "private",
          resources: [{ uri: "report://slow", name: "slow_report", description: "Slow report" }],
        },
      });
      return;
    }
    if (body.method === "prompts/list") {
      machineJson(res, {
        jsonrpc: "2.0",
        id: body.id,
        result: {
          resultType: "complete",
          ttlMs: 60_000,
          cacheScope: "private",
          prompts: [],
        },
      });
      return;
    }
    res.writeHead(404).end();
  });
  const url = `${await server.listen()}/mcp`;
  onTestFinished(() => server.close());
  return { url };
}
