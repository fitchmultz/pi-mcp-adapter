import fs, { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { VerifiedSkillBundle } from "../mcp-skills.ts";
import {
  getServerSkillsDir,
  getSkillsRootDir,
  materializeVerifiedSkills,
} from "../mcp-skills-fs.ts";
import {
  completeSessionShutdownReloadSkills,
  takeSessionStartReloadSkills,
} from "../mcp-skills-reload.ts";
import {
  clearReloadSkillsMap,
  consumeReloadSkillsMap,
  stashReloadSkillsMap,
} from "../mcp-skills-stash.ts";
import { getActiveSkillPaths, syncAllStateSkills } from "../mcp-skills-store.ts";
import { createActivationFixture } from "./fixtures/strict-activation-boundaries.ts";
import { createSkillsWorkspace, skillsServer } from "./fixtures/skills-workspace.ts";

const skillText = (name: string) => `---\nname: ${name}\ndescription: Test skill.\n---\nBody.\n`;
const bundle = (name: string): VerifiedSkillBundle => ({
  dirName: name,
  metadata: { name, description: "Test skill.", uri: `skill://${name}/SKILL.md` },
  files: [{ relativeSegments: ["SKILL.md"], content: Buffer.from(skillText(name)) }],
});

async function activation() {
  const host = await createActivationFixture();
  onTestFinished(() => host.dispose());
  return host;
}

it("reloads with the same session ID remain isolated across resolved agent directories", async () => {
  const host = await activation();
  const wire = await host.wire();
  const agentA = join(host.directory, "agent-a");
  const agentB = join(host.directory, "agent-b");
  const a = host.state({ agentDir: agentA, config: { mcpServers: { demo: wire.definition } } });
  const b = host.state({ agentDir: agentB, config: { mcpServers: { demo: wire.definition } } });
  const ctx = { sessionManager: { getSessionId: () => "shared-session" } };
  const id = ctx.sessionManager.getSessionId();
  const connA = await a.manager.connect("demo", wire.definition);
  const connB = await b.manager.connect("demo", wire.definition);
  connA.verifiedSkillBundles = [bundle("alpha")];
  connB.verifiedSkillBundles = [bundle("beta")];
  syncAllStateSkills(a);
  syncAllStateSkills(b);
  try {
    completeSessionShutdownReloadSkills({ reason: "reload" }, ctx, undefined, a);
    completeSessionShutdownReloadSkills({ reason: "reload" }, ctx, undefined, b);
    completeSessionShutdownReloadSkills({ reason: "quit" }, ctx, undefined, b);
    expect.soft(consumeReloadSkillsMap(id)).toBeUndefined();
    // Remove the fallback to ensure session start actually consumes the saved snapshot.
    const replacement = host.state({ agentDir: agentA });
    expect(
      takeSessionStartReloadSkills({ reason: "reload" }, ctx, replacement)?.get("demo")?.bundles[0]
        ?.dirName,
    ).toBe("alpha");
    stashReloadSkillsMap(
      id,
      new Map([["demo", { configHash: "synthetic", bundles: [bundle("alpha")] }]]),
      `${agentA}/../agent-a`,
    );
    vi.stubEnv("PI_CODING_AGENT_DIR", agentA);
    expect(consumeReloadSkillsMap(id)?.has("demo")).toBe(true);
  } finally {
    clearReloadSkillsMap(id, agentA);
    clearReloadSkillsMap(id, agentB);
  }
});

it("does not chmod or write through a symlinked skills root", () => {
  const { agentDir, root } = createSkillsWorkspace();
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o755 });
  chmodSync(outside, 0o755);
  symlinkSync(outside, getSkillsRootDir(agentDir), "dir");
  expect
    .soft(() =>
      materializeVerifiedSkills({
        agentDir,
        runtimeId: "runtime",
        serverName: "demo",
        bundles: [bundle("alpha")],
      }),
    )
    .toThrow();
  expect.soft(statSync(outside).mode & 0o777).toBe(0o755);
  expect(existsSync(join(outside, "runtime"))).toBe(false);
});

it("a permission failure before publication leaves the prior skill directory intact", () => {
  const { agentDir } = createSkillsWorkspace();
  const input = { agentDir, runtimeId: "runtime", serverName: "demo" };
  const live = getServerSkillsDir(input.runtimeId, input.serverName, input.agentDir);
  const { paths } = materializeVerifiedSkills({ ...input, bundles: [bundle("alpha")] });
  const original = readFileSync(join(live, "alpha", "SKILL.md"), "utf8");
  expect(paths).toEqual([join(live, "alpha")]);
  const chmod = fs.chmodSync;
  const failPromotion = vi.spyOn(fs, "chmodSync").mockImplementation((path, mode) => {
    if (
      typeof path === "string" &&
      dirname(path) === dirname(live) &&
      existsSync(join(path, "beta", "SKILL.md"))
    ) {
      throw new Error("cannot make published directory private");
    }
    chmod(path, mode);
  });
  syncBuiltinESMExports();
  try {
    expect(() => materializeVerifiedSkills({ ...input, bundles: [bundle("beta")] })).toThrow(
      "cannot make published directory private",
    );
  } finally {
    failPromotion.mockRestore();
    syncBuiltinESMExports();
  }
  expect(readFileSync(join(live, "alpha", "SKILL.md"), "utf8")).toBe(original);
  expect(existsSync(join(live, "beta"))).toBe(false);
});

it("keeps verified files across idle close and removes them on explicit disconnect", async () => {
  const host = await activation();
  const state = await host.initialize({
    config: { mcpServers: { live: skillsServer("valid", { lifecycle: "eager" }) } },
  });
  await state.manager.waitForSkills(["live"]);
  syncAllStateSkills(state);
  const files = getActiveSkillPaths(state).map((path) => join(path, "SKILL.md"));
  expect(files).toHaveLength(2);
  const original = files.map((file) => readFileSync(file, "utf8"));
  await state.manager.close("live", "idle");
  expect(files.map((file) => readFileSync(file, "utf8"))).toEqual(original);
  await state.manager.close("live", "disconnect");
  expect(files.some((file) => existsSync(file))).toBe(false);
  expect(getActiveSkillPaths(state)).toEqual([]);
}, 15_000);
