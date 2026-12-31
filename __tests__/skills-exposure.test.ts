import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import type { McpConfig } from "../types.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import { createSkillsWorkspace, skillsServer } from "./fixtures/skills-workspace.ts";

it("delivers verified skills to Pi with private files and a visible skill count", async () => {
  const ws = createSkillsWorkspace();
  const host = await ws.mount({
    config: {
      mcpServers: {
        alpha: skillsServer("valid", { lifecycle: "eager" }),
        plain: skillsServer("no-skills", { lifecycle: "eager" }),
      },
    },
  });
  const starting = host.start();
  const { skillPaths } = await host.discover();
  await starting;
  expect(skillPaths.map(({ path }) => basename(path))).toEqual(["alpha-skill", "beta-skill"]);

  const { path } = requireValue(skillPaths[0]);
  const loaded = loadSkillsFromDir({ dir: path, source: "mcp" });
  expect(loaded.diagnostics).toEqual([]);
  expect(loaded.skills.map((skill) => skill.name)).toEqual(["alpha-skill"]);
  expect(statSync(path).mode & 0o777).toBe(0o700);
  expect(statSync(join(path, "SKILL.md")).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(path, "references", "guide.md"), "utf8")).toContain(
    "Use verified skills.",
  );
  expect(host.status()).toHaveProperty("totalSkills", 2);
  expect(host.status()).toHaveProperty("servers.0.skillCount", 2);
  const status = await host.gateway({ action: "status" });
  expect(
    status.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n"),
  ).toContain("2 skills");
});

const exposureCases: { scope: string; config: McpConfig; names: string[] }[] = [
  {
    scope: "global",
    config: {
      settings: { exposeSkills: false },
      mcpServers: { alpha: skillsServer("valid", { lifecycle: "eager", exposeSkills: true }) },
    },
    names: [],
  },
  {
    scope: "per server",
    config: {
      mcpServers: {
        hidden: skillsServer("valid", { lifecycle: "eager", exposeSkills: false }),
        shown: skillsServer("updated", { lifecycle: "eager", exposeSkills: true }),
      },
    },
    names: ["gamma-skill"],
  },
];
it.each(exposureCases)("honors skill exposure settings $scope", async ({ config, names }) => {
  const host = await createSkillsWorkspace().mount({ config });
  await host.start();
  expect((await host.discover()).skillPaths.map(({ path }) => basename(path))).toEqual(names);
});

it.each(["disable", "revoke trust"])(
  "removes project skills from Pi and disk on %s while keeping global skills",
  async (action) => {
    const ws = createSkillsWorkspace();
    ws.writeGlobal({ mcpServers: { global: skillsServer("updated", { lifecycle: "eager" }) } });
    ws.writeProject({ mcpServers: { project: skillsServer("valid", { lifecycle: "eager" }) } });
    const host = await ws.mount({ trusted: false });
    await host.start();
    expect((await host.discover()).skillPaths.map(({ path }) => basename(path))).toEqual([
      "gamma-skill",
    ]);

    host.setTrusted(true);
    await host.start("reload");
    const { skillPaths } = await host.discover("reload");
    expect(ws.skillNames()).toEqual(["alpha-skill", "beta-skill", "gamma-skill"]);
    const projectDir = dirname(
      requireValue(skillPaths.find(({ path }) => basename(path) === "alpha-skill")).path,
    );

    if (action === "disable") {
      await host.command("disable project");
    } else {
      host.setTrusted(false);
    }
    expect((await host.discover()).skillPaths.map(({ path }) => basename(path))).toEqual([
      "gamma-skill",
    ]);
    expect(existsSync(projectDir)).toBe(false);
  },
);

it("exposes skills after moving from an untrusted project into a trusted one", async () => {
  const ws = createSkillsWorkspace();
  const trustedProject = join(ws.root, "trusted");
  const server = skillsServer("controlled", { lifecycle: "eager", cwd: ws.project });
  ws.writeProject({ mcpServers: { demo: { ...server, exposeSkills: false } } });
  ws.writeProject({ mcpServers: { demo: server } }, trustedProject);
  const host = await ws.mount({ trusted: false });
  await host.start();
  expect((await host.discover()).skillPaths).toEqual([]);

  host.setTrusted(true);
  await host.moveTo(trustedProject);
  await expect.poll(ws.skillNames).toEqual(["v1-skill"]);
  expect(host.notify).toHaveBeenCalledWith(expect.stringContaining("/reload"), "info");
});

it("rejects dynamic, bad-digest, and traversal skills while serving valid siblings and tools", async () => {
  const ws = createSkillsWorkspace();
  const host = await ws.mount({
    config: { mcpServers: { mixed: skillsServer("mixed", { lifecycle: "eager" }) } },
  });
  await host.start();
  const { skillPaths } = await host.discover();
  expect(skillPaths.map(({ path }) => basename(path))).toEqual(["valid-skill"]);
  expect(ws.skillNames()).toEqual(["valid-skill"]);
  expect((await host.server("mixed").call("ping")).content[0]).toMatchObject({
    type: "text",
    text: "pong:mixed",
  });
});

it("keeps tool calls working when the skills root is blocked by a file", async () => {
  const ws = createSkillsWorkspace();
  const blocked = join(ws.agentDir, "mcp-skills");
  writeFileSync(blocked, "existing file");
  const host = await ws.mount({
    config: { mcpServers: { live: skillsServer("valid", { lifecycle: "eager" }) } },
  });
  await host.start();
  expect((await host.discover()).skillPaths).toEqual([]);
  expect((await host.server("live").call("ping")).content[0]).toMatchObject({
    type: "text",
    text: "pong:valid",
  });
  expect(host.notify).toHaveBeenCalledWith(
    expect.stringContaining("failed to materialize skills"),
    "warning",
  );
  expect(readFileSync(blocked, "utf8")).toBe("existing file");
});
