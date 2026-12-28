import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const OPTIONAL_HOST_PEERS = [
  "@earendil-works/chord",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-durable",
  "@earendil-works/pi-roam",
  "@earendil-works/pi-tui",
  "typebox",
];

/**
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 */
function importStandaloneRuntime(cwd, env) {
  const { NODE_PATH: _ignoredNodePath, ...cleanEnv } = env;
  const script = `
    const mod = await import("@fitchmultz/pi-mcp-adapter/runtime");
    const oauth = mod.createOAuthRuntime();
    const mgr = new mod.McpServerManager(${JSON.stringify(cwd)});
    mgr.setOAuthRuntime(oauth);
    await mgr.closeAll();
    await mod.shutdownOAuth(oauth);

    const durable = await import("@fitchmultz/pi-mcp-adapter/durable");
    const adapter = durable.createDurableMcpAdapter({
      cwd: ${JSON.stringify(cwd)},
      config: { mcpServers: {} },
    });
    await adapter.start();
    await adapter.close();
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd,
    env: cleanEnv,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(
    result.status,
    0,
    `Standalone @fitchmultz/pi-mcp-adapter/runtime import failed in ${cwd}:\n${String(result.error ?? "")}\n${result.stderr}\n${result.stdout}`,
  );
}

/**
 * Verify the production `--omit=dev` install loads `@fitchmultz/pi-mcp-adapter/runtime`
 * in plain Node without optional Pi/TypeBox host peers, both directly and through an
 * external symlink matching standalone daemon layouts.
 *
 * @param {string} consumer
 * @param {NodeJS.ProcessEnv} [env]
 */
export function verifyStandaloneRuntime(consumer, env = process.env) {
  const installed = join(consumer, "node_modules", "@fitchmultz", "pi-mcp-adapter");
  for (const name of OPTIONAL_HOST_PEERS) {
    assert.ok(
      !existsSync(join(consumer, "node_modules", name)),
      `Standalone consumer unexpectedly contains optional peer ${name}`,
    );
    assert.ok(
      !existsSync(join(installed, "node_modules", name)),
      `Installed package unexpectedly contains optional peer ${name}`,
    );
  }

  importStandaloneRuntime(consumer, env);

  const linkedConsumer = mkdtempSync(join(tmpdir(), "mcp-standalone-link-"));
  try {
    const linkTarget = join(linkedConsumer, "node_modules", "@fitchmultz", "pi-mcp-adapter");
    mkdirSync(dirname(linkTarget), { recursive: true });
    symlinkSync(installed, linkTarget, "junction");
    importStandaloneRuntime(linkedConsumer, env);
  } finally {
    rmSync(linkedConsumer, { recursive: true, force: true });
  }
}
