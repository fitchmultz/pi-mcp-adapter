import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  getMcpDiscoverySummary,
  getServerProvenance,
  loadMcpConfig,
} from "../../dist/public-runtime.js";

describe("SDK subpath packaging guarantees", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("imports built @fitchmultz/pi-mcp-adapter/types in a cold Node process without loading zod", () => {
    const distTypesUrl = pathToFileURL(resolve("dist/public-types.js")).href;
    const loaderScript = `
      import { registerHooks } from "node:module";
      const loaded = [];
      registerHooks({
        resolve(specifier, context, nextResolve) {
          loaded.push(specifier);
          if (specifier === "zod" || specifier.startsWith("zod/")) {
            throw new Error("Unexpected zod import: " + specifier);
          }
          return nextResolve(specifier, context);
        },
      });
      const mod = await import(${JSON.stringify(distTypesUrl)});
      if (typeof mod.MCP_STATUS_EVENT !== "string") throw new Error("Missing MCP_STATUS_EVENT");
      if (typeof mod.isToolAllowed !== "function") throw new Error("Missing isToolAllowed");
      if (typeof mod.SERVER_STREAM_RESULT_PATCH_METHOD !== "string") {
        throw new Error("Missing SERVER_STREAM_RESULT_PATCH_METHOD");
      }
      if ("McpConfigSchema" in mod || "ServerEntrySchema" in mod || "parseMcpConfig" in mod) {
        throw new Error("Unexpected runtime Zod schema export on /types");
      }
      console.log(JSON.stringify({ event: mod.MCP_STATUS_EVENT, exports: Object.keys(mod).sort(), loaded }));
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", loaderScript], {
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    const parsed = z
      .object({
        event: z.string(),
        exports: z.array(z.string()),
        loaded: z.array(z.string()),
      })
      .parse(JSON.parse(result.stdout));
    expect(parsed.event).toBe("fitch-mcp-adapter/status/v1");
    expect(
      parsed.loaded.some((specifier) => specifier === "zod" || specifier.startsWith("zod/")),
    ).toBe(false);
  });

  it(
    "keeps OAuth and oversized structured results intact on first use after a dist swap",
    { timeout: 20_000 },
    () => {
      const root = mkdtempSync(join(tmpdir(), "pi-mcp-upgrade-"));
      tempRoots.push(root);
      symlinkSync(resolve("node_modules"), join(root, "node_modules"), "junction");
      const dist = join(root, "dist");
      mkdirSync(dist);
      // Load unbundled owners at the URLs a running gateway already has cached.
      for (const name of ["mcp-oauth-runtime", "mcp-script-output"]) {
        const source = pathToFileURL(resolve(`${name}.ts`)).href;
        writeFileSync(join(dist, `${name}.js`), `export * from ${JSON.stringify(source)};`);
      }
      const probe = `
      import assert from "node:assert/strict";
      import { cpSync, rmSync } from "node:fs";
      import { resolve } from "node:path";
      import { pathToFileURL } from "node:url";
      import { createTestState } from "./__tests__/test-state.ts";
      const dist = ${JSON.stringify(dist)};
      const load = name => import(pathToFileURL(resolve(dist, name + ".js")));
      const owner = await load("mcp-oauth-runtime");
      const output = await load("mcp-script-output");
      const runtime = owner.createOAuthRuntime();
      rmSync(dist, { recursive: true });
      cpSync("dist", dist, { recursive: true });
      const flow = await load("mcp-auth-flow");
      await flow.shutdownOAuth(runtime);
      assert(runtime.signal.aborted);

      const { executeCall } = await load("proxy-call");
      const state = createTestState({
        config: {
          mcpServers: { demo: { command: process.execPath, args: [resolve("__tests__/fixtures/output-server.mjs")] } },
          settings: { outputGuard: { detailsMaxBytes: 100 } },
        },
        outputDirectory: ${JSON.stringify(root)},
      });
      try {
        const text = "x".repeat(5000);
        const result = await executeCall(state, { serverOverride: "demo", toolName: "echo", args: { text } });
        assert.equal(result.details.mcpResult?.omitted, true);
        const gateway = output.withMcpScriptOutput(result);
        assert.equal(gateway.structuredContent.mcpAdapter.omitted, false);
        assert.equal(gateway.structuredContent.mcpResult.structuredContent.echo, text);
        assert.equal(output.nativeMcpResult(result).structuredContent.structuredContent.echo, text);
      } finally {
        await state.manager.closeAll();
        await state.owner.stop("complete");
      }
    `;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
        env: { ...process.env, HOME: root, PI_CODING_AGENT_DIR: root },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
    },
  );

  it(
    "imports built @fitchmultz/pi-mcp-adapter/runtime in a cold Node process without optional host peers",
    { timeout: 20_000 },
    () => {
      const distRuntimeUrl = pathToFileURL(resolve("dist/public-runtime.js")).href;
      const distHandlerUrl = pathToFileURL(resolve("dist/elicitation-handler.js")).href;
      const root = mkdtempSync(join(tmpdir(), "pi-mcp-sdk-standalone-runtime-"));
      const fixture = resolve("__tests__/runtime/fixtures/elicitation-server.mjs");
      const message = `e\u0301\t${"界".repeat(128)}`;
      tempRoots.push(root);
      const loaderScript = `
      import { registerHooks } from "node:module";
      const forbidden = [
        "@modelcontextprotocol/client",
        "@earendil-works/pi-ai",
        "@earendil-works/pi-coding-agent",
        "@earendil-works/pi-tui",
        "typebox",
      ];
      const loaded = [];
      const isOptionalPeer = (specifier) =>
        specifier === "typebox" ||
        specifier.startsWith("typebox/") ||
        specifier.startsWith("@earendil-works/pi-");
      registerHooks({
        resolve(specifier, context, nextResolve) {
          loaded.push(specifier);
          if (forbidden.some((pkg) => specifier === pkg || specifier.startsWith(pkg + "/"))) {
            throw new Error("Unexpected optional host peer import: " + specifier);
          }
          return nextResolve(specifier, context);
        },
      });
      const mod = await import(${JSON.stringify(distRuntimeUrl)});
      const coldLoaded = [...loaded];
      const oauth = mod.createOAuthRuntime();
      const mgr = new mod.McpServerManager(${JSON.stringify(root)});
      mgr.setOAuthRuntime(oauth);
      forbidden.splice(forbidden.indexOf("@modelcontextprotocol/client"), 1);
      const handler = await import(${JSON.stringify(distHandlerUrl)});
      const directTitles = [];
      const directResult = await handler.handleElicitationRequest(
        {
          serverName: "standalone",
          allowUrl: false,
          ui: {
            select: async (title, actions) => {
              directTitles.push(title);
              return actions[0];
            },
            input: async () => "stock-pi-user",
            notify: () => {},
          },
        },
        {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: ${JSON.stringify(message)},
            requestedSchema: { type: "object", properties: {} },
          },
        },
      );
      const titles = [];
      mgr.setElicitationConfig({
        allowUrl: false,
        ui: {
          select: async (title, actions) => {
            titles.push(title);
            return actions[0];
          },
          input: async () => "stock-pi-user",
          notify: () => {},
        },
      });
      try {
        const connection = await mgr.connect("real", {
          command: process.execPath,
          args: [${JSON.stringify(fixture)}],
        });
        await connection.client.callTool({
          name: "form",
          arguments: { message: ${JSON.stringify(message)} },
        });
      } finally {
        await mgr.closeAll();
        await mod.shutdownOAuth(oauth);
      }
      console.log(JSON.stringify({
        exports: Object.keys(mod).sort(),
        titles,
        directTitles,
        directResult,
        coldOptionalPeers: coldLoaded.filter(isOptionalPeer),
        fallbackOptionalPeers: loaded.slice(coldLoaded.length).filter(isOptionalPeer),
      }));
    `;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", loaderScript], {
        env: { ...process.env, COLUMNS: "132", LINES: "18" },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      const parsed = z
        .object({
          exports: z.array(z.string()),
          titles: z.array(z.string()),
          directTitles: z.array(z.string()),
          directResult: z.object({
            action: z.string(),
            content: z.record(z.string(), z.unknown()).optional(),
          }),
          coldOptionalPeers: z.array(z.string()),
          fallbackOptionalPeers: z.array(z.string()),
        })
        .parse(JSON.parse(result.stdout));
      expect(parsed.exports).toContain("McpServerManager");
      expect(parsed.exports).toContain("createOAuthRuntime");
      const consentTitle = parsed.titles.find((title) => title.includes("界"));
      expect(consentTitle).toBe(`MCP Input Request\nServer: real\n\n${message}`);
      const directConsentTitle = parsed.directTitles.find((title) => title.includes("界"));
      expect(directConsentTitle).toBe(`MCP Input Request\nServer: standalone\n\n${message}`);
      expect(parsed.directResult).toEqual({ action: "accept", content: {} });
      expect(parsed.coldOptionalPeers).toEqual([]);
      expect(parsed.fallbackOptionalPeers).toEqual([]);
    },
  );

  it("imports built @fitchmultz/pi-mcp-adapter/durable in a cold Node process without optional host peers", () => {
    const distDurableUrl = pathToFileURL(resolve("dist/durable.js")).href;
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-sdk-standalone-durable-"));
    tempRoots.push(root);
    const loaderScript = `
      import { registerHooks } from "node:module";
      const forbidden = [
        "@modelcontextprotocol/client",
        "@earendil-works/chord",
        "@earendil-works/pi-ai",
        "@earendil-works/pi-coding-agent",
        "@earendil-works/pi-durable",
        "@earendil-works/pi-roam",
        "@earendil-works/pi-tui",
        "typebox",
      ];
      const loaded = [];
      registerHooks({
        resolve(specifier, context, nextResolve) {
          loaded.push(specifier);
          if (forbidden.some((pkg) => specifier === pkg || specifier.startsWith(pkg + "/"))) {
            throw new Error("Unexpected optional host peer import: " + specifier);
          }
          return nextResolve(specifier, context);
        },
      });
      const mod = await import(${JSON.stringify(distDurableUrl)});
      const adapter = mod.createDurableMcpAdapter({
        cwd: ${JSON.stringify(root)},
        config: { mcpServers: {} },
      });
      await adapter.start();
      await adapter.close();
      console.log(JSON.stringify({ exports: Object.keys(mod).sort(), loaded }));
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", loaderScript], {
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    const parsed = z
      .object({
        exports: z.array(z.string()),
        loaded: z.array(z.string()),
      })
      .parse(JSON.parse(result.stdout));
    expect(parsed.exports).toEqual(["createDurableMcpAdapter", "hasAdapterSpecificServerConfig"]);
    expect(
      parsed.loaded.some(
        (specifier) =>
          specifier === "typebox" ||
          specifier.startsWith("typebox/") ||
          specifier === "@earendil-works/chord" ||
          specifier.startsWith("@earendil-works/chord/") ||
          specifier === "@earendil-works/pi-ai" ||
          specifier.startsWith("@earendil-works/pi-ai/") ||
          specifier === "@earendil-works/pi-coding-agent" ||
          specifier.startsWith("@earendil-works/pi-coding-agent/") ||
          specifier === "@earendil-works/pi-durable" ||
          specifier.startsWith("@earendil-works/pi-durable/") ||
          specifier === "@earendil-works/pi-roam" ||
          specifier.startsWith("@earendil-works/pi-roam/") ||
          specifier === "@earendil-works/pi-tui" ||
          specifier.startsWith("@earendil-works/pi-tui/"),
      ),
    ).toBe(false);
  });

  it("exports loadMcpConfig, getMcpDiscoverySummary, and getServerProvenance from /runtime", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-sdk-runtime-"));
    tempRoots.push(root);
    const home = join(root, "home");
    const agentDir = join(home, ".pi", "agent");
    const project = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(project, ".mcp.json"),
      JSON.stringify({ mcpServers: { docs: { url: "https://docs.example.com/mcp" } } }),
      "utf8",
    );

    const prevHome = process.env["HOME"];
    const prevAgent = process.env["PI_CODING_AGENT_DIR"];
    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    try {
      const config = loadMcpConfig(undefined, project);
      expect(config.mcpServers["docs"]?.url).toBe("https://docs.example.com/mcp");
      const summary = getMcpDiscoverySummary(undefined, project);
      expect(
        summary.sources.some(
          (s) => s.path === join(project, ".mcp.json") && s.exists && s.serverCount === 1,
        ),
      ).toBe(true);
      const provenance = getServerProvenance(undefined, project).get("docs");
      expect(provenance?.kind).toBe("project");
      expect(provenance?.path).toBe(join(project, ".pi", "fitch-mcp-adapter", "mcp.json"));
    } finally {
      if (prevHome === undefined) {
        delete process.env["HOME"];
      } else {
        process.env["HOME"] = prevHome;
      }
      if (prevAgent === undefined) {
        delete process.env["PI_CODING_AGENT_DIR"];
      } else {
        process.env["PI_CODING_AGENT_DIR"] = prevAgent;
      }
    }
  });
});
