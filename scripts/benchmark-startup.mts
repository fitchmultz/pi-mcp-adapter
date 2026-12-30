// node scripts/benchmark-startup.mts /path/to/baseline/dist [pairs]
// Build both revisions with the same Node, lockfile and host. Timings are milliseconds.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function tools(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    name: `search_records_${i}`,
    description:
      "Search the issue tracker for records matching a query. Results can be filtered by project, author, status and date, and paginated by cursor. Omit optional parameters to use the default account filters.",
    inputSchema: {
      type: "object" as const,
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          description: "Free-text query. Wrap phrases in quotes for exact matches.",
        },
        filter: {
          type: "object",
          properties: {
            project: { type: "string", description: "Project identifier or name." },
            author: { type: "string", description: "Account ID of the author." },
            status: {
              type: "array",
              items: { type: "string", enum: ["active", "backlog", "done", "cancelled"] },
            },
            createdAfter: { type: "string", format: "date-time" },
          },
        },
        cursor: {
          type: "string",
          description: "Pagination cursor returned by the previous request.",
        },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
      },
      required: ["query"],
    },
    outputSchema: {
      type: "object" as const,
      properties: {
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              priority: { type: "integer" },
              updatedAt: { type: "string", format: "date-time" },
            },
            required: ["id", "title"],
          },
        },
        nextCursor: { type: "string" },
      },
      required: ["rows"],
    },
  }));
}

const names = Array.from({ length: 15 }, (_, i) => `server${i}`);
const server = (name: string) => ({ url: `https://${name}.example.test/mcp` });
const config = { mcpServers: Object.fromEntries(names.map((name) => [name, server(name)])) };
const activeTools = 187 + 4 * 100;

async function fixture() {
  const { computeServerHash } = await import("../metadata-cache.ts");
  const servers = Object.fromEntries(
    names.map((name, i) => [
      name,
      {
        configHash: computeServerHash(server(i < 5 ? name : `old-${name}`)),
        cachedAt: Date.now(),
        tools: tools(i === 0 ? 187 : 100),
        resources: [],
        prompts: [{ name: "review", description: "Review recent changes" }],
      },
    ]),
  );
  return JSON.stringify({ version: 2, servers });
}

async function serve() {
  const { McpServer } = await import("@modelcontextprotocol/server");
  const { StdioServerTransport } = await import("@modelcontextprotocol/server/stdio");
  const mcp = new McpServer({ name: "benchmark", version: "1.0.0" });
  mcp.server.registerCapabilities({ tools: {} });
  mcp.server.setRequestHandler("tools/list", async () => ({ tools: tools(187) }));
  await mcp.connect(new StdioServerTransport());
}

async function publish() {
  const { McpServerManager } = await import("../public-runtime.ts");
  const manager = new McpServerManager();
  const callbacks = manager["callbacks"];
  const original = callbacks.publish.bind(callbacks);
  let elapsed = -1;
  callbacks.publish = (connection) => {
    const start = performance.now();
    original(connection);
    elapsed = performance.now() - start;
  };
  try {
    const connection = await manager.connect("benchmark", {
      command: process.execPath,
      args: [import.meta.filename, "serve"],
    });
    assert.deepEqual(connection.tools, tools(187));
    assert(elapsed >= 0);
    return elapsed;
  } finally {
    await manager.closeAll();
  }
}

async function sample(dist: string) {
  // Keep the source types but exercise the shipped split bundles from each revision.
  const hooks = registerHooks({
    resolve(specifier, ctx, next) {
      if (
        ctx.parentURL === import.meta.url &&
        ["../index.ts", "../host-live-toggle.ts", "../public-runtime.ts"].includes(specifier)
      ) {
        return next(pathToFileURL(resolve(dist, specifier.slice(3, -3) + ".js")).href, ctx);
      }
      return next(specifier, ctx);
    },
  });
  const { createTestExtensionContext } = await import("../__tests__/test-extension-context.ts");
  const { createMcpAdapter } = await import("../index.ts");
  const { initTheme } = await import("@earendil-works/pi-coding-agent");
  initTheme("dark");
  const host = await createTestExtensionContext("builtin");
  const errors: string[] = [];
  host.runner.onError((error) => errors.push(error.error));
  host.runner.setUIContext(host.runner.getUIContext(), "tui");
  createMcpAdapter({ config })(host.api);
  const start = performance.now();
  await host.runner.emit({ type: "session_start", reason: "startup" });
  const session = performance.now() - start;
  const count = () => host.api.getAllTools().filter((tool) => tool.name.startsWith("mcp__")).length;
  assert.deepEqual(errors, []);
  assert(count() === activeTools, `registered ${count()} tools instead of ${activeTools}`);
  await host.runner.emit({ type: "session_shutdown", reason: "quit" });
  await host.dispose();
  const { loadHostModules } = await import("../host-live-toggle.ts");
  const { metadataCache, toolLoader } = await loadHostModules();
  const path = metadataCache.getMetadataCachePath();
  writeFileSync(path, readFileSync(path));
  const beforeLoad = performance.now();
  const cache = metadataCache.loadMetadataCache(true, config);
  const load = performance.now() - beforeLoad;
  assert(cache?.servers["server0"]);
  const catalogHost = await createTestExtensionContext("builtin");
  const loader = toolLoader.createToolLoader(catalogHost.api, {
    getState: () => null,
    getInitPromise: () => null,
  });
  const beforeSync = performance.now();
  loader.sync(config, cache);
  const sync = performance.now() - beforeSync;
  assert(
    catalogHost.api.getAllTools().filter((tool) => tool.name.startsWith("mcp__")).length ===
      activeTools,
  );
  await catalogHost.dispose();
  const saves: number[] = [];
  for (let i = 0; i < 6; i++) {
    const entry = { ...cache.servers["server0"], instructions: `refresh ${i}` };
    const beforeSave = performance.now();
    const result = metadataCache.saveMetadataCache({ version: 2, servers: { server0: entry } });
    saves.push(performance.now() - beforeSave);
    assert.equal(result, "saved");
    const saved = readFileSync(path, "utf8");
    assert(saved.includes(`"instructions":"refresh ${i}"`));
    assert(saved.includes('"server14":'));
  }
  const publication = await publish();
  hooks.deregister();
  return {
    session,
    load,
    sync,
    firstSave: saves[0],
    save: median(saves.slice(1)),
    publish: publication,
  };
}

function median(numbers: number[]) {
  const sorted = numbers.toSorted((a, b) => a - b);
  const value = sorted[Math.floor(sorted.length / 2)];
  assert(value !== undefined);
  return value;
}

async function compare(baseline: string, pairs: number) {
  const cache = await fixture();
  const root = mkdtempSync(join(tmpdir(), "mcp-startup-"));
  const path = join(root, "fitch-mcp-adapter", "mcp-cache.json");
  try {
    mkdirSync(dirname(path));
    console.log(JSON.stringify({ bytes: Buffer.byteLength(cache), activeTools, pairs }));
    for (let i = 0; i < pairs; i++) {
      const pair: Record<string, unknown> = {};
      for (const label of randomInt(2) === 0 ? ["before", "after"] : ["after", "before"]) {
        writeFileSync(path, cache);
        pair[label] = JSON.parse(
          execFileSync(
            process.execPath,
            [import.meta.filename, "sample", label === "before" ? baseline : "dist"],
            {
              encoding: "utf8",
              env: { ...process.env, PI_CODING_AGENT_DIR: root, HOME: root, MCP_DIRECT_TOOLS: "" },
            },
          ),
        );
      }
      console.log(JSON.stringify(pair));
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

const [, , mode, option] = process.argv;
assert(mode !== undefined, "Supply the baseline dist directory");
if (mode === "serve") {
  await serve();
} else if (mode === "sample") {
  assert(option !== undefined);
  console.log(JSON.stringify(await sample(option)));
} else {
  await compare(mode, Number(option ?? 12));
}
