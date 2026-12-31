import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { loadMetadataCache } from "../metadata-cache.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import { createSkillsWorkspace, skillsServer } from "./fixtures/skills-workspace.ts";

it("keeps cached lazy skills disconnected on startup and when entering the project", async () => {
  const ws = createSkillsWorkspace();
  ws.writeProject({ mcpServers: { lazy: skillsServer("valid") } });
  const first = await ws.mount();
  await first.start();
  expect((await first.discover()).skillPaths).toEqual([]);
  await first.gateway({ action: "connect", server: "lazy" });
  await expect.poll(ws.skillNames).toEqual(["alpha-skill", "beta-skill"]);
  expect(first.notify).toHaveBeenCalledWith(expect.stringContaining("/reload"), "info");
  await first.command("reconnect lazy");
  expect(first.reload).toHaveBeenCalledOnce();
  await first.shutdown("quit");
  expect(
    loadMetadataCache(true)
      ?.servers["lazy"]?.skills?.map(({ name }) => name)
      .sort(),
  ).toEqual(["alpha-skill", "beta-skill"]);

  const fresh = await ws.mount();
  await fresh.start();
  expect((await fresh.discover()).skillPaths).toEqual([]);
  expect(fresh.status()).toMatchObject({
    connectedCount: 0,
    servers: [expect.objectContaining({ name: "lazy", status: "cached" })],
  });
  await fresh.shutdown("quit");

  const outside = join(ws.root, "outside");
  mkdirSync(outside);
  const changing = await ws.mount({ cwd: outside });
  await changing.start();
  await changing.moveTo(ws.project);
  expect(changing.status()).toMatchObject({
    connectedCount: 0,
    servers: [expect.objectContaining({ name: "lazy", status: "cached" })],
  });
  expect(ws.skillNames()).toEqual([]);
});

it.each(["config change", "new session"])(
  "carries lazy skills through consecutive reloads without reconnecting and drops them on %s",
  async (exit) => {
    const ws = createSkillsWorkspace();
    ws.writeProject({ mcpServers: { lazy: skillsServer("valid") } });
    const mount = () => ws.mount({ sessionId: "reload-skills" });
    const first = await mount();
    await first.start();
    await first.gateway({ action: "connect", server: "lazy" });
    await expect.poll(ws.skillNames).toEqual(["alpha-skill", "beta-skill"]);
    await first.shutdown("reload");
    expect(ws.skillNames()).toEqual([]);

    for (let count = 0; count < 2; count += 1) {
      const next = await mount();
      const starting = next.start("reload");
      expect((await next.discover("reload")).skillPaths.map(({ path }) => basename(path))).toEqual([
        "alpha-skill",
        "beta-skill",
      ]);
      await starting;
      expect(next.status()).toMatchObject({ connectedCount: 0 });
      await next.shutdown(count === 1 && exit === "new session" ? "new" : "reload");
    }

    if (exit === "config change") {
      ws.writeProject({ mcpServers: { lazy: skillsServer("updated") } });
    }
    const final = await mount();
    const reason = exit === "config change" ? "reload" : "new";
    await final.start(reason);
    expect((await final.discover(reason === "new" ? "startup" : "reload")).skillPaths).toEqual([]);
    await final.gateway({ action: "connect", server: "lazy" });
    await expect
      .poll(ws.skillNames)
      .toEqual(exit === "config change" ? ["gamma-skill"] : ["alpha-skill", "beta-skill"]);
  },
);

it("carries late eager skills through reload until a fresh verification rejects them", async () => {
  const ws = createSkillsWorkspace();
  const options = {
    sessionId: "late-eager-reload",
    config: {
      mcpServers: {
        live: skillsServer("controlled", {
          lifecycle: "eager",
          env: { PI_MCP_TEST_PAUSE_SKILL_READ: "1" },
        }),
      },
    },
  };
  const first = await ws.mount(options);
  await first.start();
  expect((await first.discover()).skillPaths).toEqual([]);
  await first.server("live").releaseRead();
  await expect.poll(ws.skillNames).toEqual(["v1-skill"]);
  expect(first.notify).toHaveBeenCalledWith(expect.stringContaining("/reload"), "info");
  await first.shutdown("reload");

  const next = await ws.mount(options);
  await next.start("reload");
  expect((await next.discover("reload")).skillPaths.map(({ path }) => basename(path))).toEqual([
    "v1-skill",
  ]);
  const live = next.server("live");
  await live.configure({ tamperReference: true });
  await live.releaseRead();
  await expect.poll(ws.skillNames).toEqual([]);
}, 15_000);

it("keeps an in-flight lazy skill read and tool calls alive across a global server cwd change", async () => {
  const ws = createSkillsWorkspace();
  ws.writeGlobal({
    mcpServers: {
      live: skillsServer("controlled", {
        cwd: ws.project,
        env: { PI_MCP_TEST_PAUSE_SKILL_READ: "1" },
      }),
    },
  });
  const host = await ws.mount();
  await host.start();
  expect((await host.discover()).skillPaths).toEqual([]);
  const live = host.server("live");
  await expect.poll(live.stats).toMatchObject({ started: 1, waitingOnRead: true });
  expect(ws.skillNames()).toEqual([]);

  const other = join(ws.root, "other");
  mkdirSync(other);
  await host.moveTo(other);
  expect(await live.stats()).toMatchObject({ started: 1, waitingOnRead: true });
  expect((await live.call("ping")).content[0]).toMatchObject({
    type: "text",
    text: "pong:controlled",
  });
  await live.releaseRead();
  await expect.poll(ws.skillNames).toEqual(["v1-skill"]);
  const { path } = requireValue((await host.discover("reload")).skillPaths[0]);
  expect(readFileSync(join(path, "references", "guide.md"), "utf8")).toBe(
    "Verified reference for the controlled skill.\n",
  );
});

it("prunes stale skill directories while retaining other live sessions' files", async () => {
  const ws = createSkillsWorkspace();
  const stale = join(ws.agentDir, "mcp-skills", "999999-crashed-session");
  const sibling = join(ws.agentDir, "mcp-skills", `${process.pid}-sibling`);
  mkdirSync(stale, { recursive: true });
  mkdirSync(sibling);
  const host = await ws.mount({
    config: { mcpServers: { live: skillsServer("valid", { lifecycle: "eager" }) } },
  });
  await host.start();
  await host.discover();
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(sibling)).toBe(true);
});

it("removes previous project files on cwd change and remaining global files on shutdown", async () => {
  const ws = createSkillsWorkspace();
  ws.writeGlobal({ mcpServers: { global: skillsServer("updated", { lifecycle: "eager" }) } });
  ws.writeProject({ mcpServers: { project: skillsServer("valid", { lifecycle: "eager" }) } });
  const host = await ws.mount();
  await host.start();
  await host.discover();
  expect(ws.skillNames()).toEqual(["alpha-skill", "beta-skill", "gamma-skill"]);

  const next = join(ws.root, "next");
  ws.writeProject(
    { mcpServers: { project: skillsServer("controlled", { lifecycle: "eager" }) } },
    next,
  );
  await host.moveTo(next);
  await expect.poll(ws.skillNames).toEqual(["gamma-skill", "v1-skill"]);
  await host.shutdown("quit");
  expect(ws.skillNames()).toEqual([]);
});
