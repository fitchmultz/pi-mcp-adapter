import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { makeConfigTempDir } from "../config-test-harness.ts";

it(
  "keeps OAuth and oversized structured results intact on first use after a dist swap",
  { timeout: 20_000 },
  () => {
    const root = makeConfigTempDir();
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
