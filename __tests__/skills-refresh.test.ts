import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadMetadataCache } from "../metadata-cache.ts";
import { createSkillsWorkspace, skillsServer } from "./fixtures/skills-workspace.ts";

const cachedNames = () => loadMetadataCache(true)?.servers["live"]?.skills?.map(({ name }) => name);

async function readySkills() {
  const ws = createSkillsWorkspace();
  ws.writeProject({ mcpServers: { live: skillsServer("controlled", { lifecycle: "eager" }) } });
  const host = await ws.mount();
  await host.start();
  await host.discover();
  expect(ws.skillNames()).toEqual(["v1-skill"]);
  return { ws, host, live: host.server("live") };
}

it("retains last-good cached skills after a transient startup skills/list failure", async () => {
  const { ws, host } = await readySkills();
  await expect.poll(cachedNames).toEqual(["v1-skill"]);
  await host.shutdown("quit");
  vi.stubEnv("PI_MCP_TEST_FAIL_SKILLS_LIST", "1");
  const fresh = await ws.mount();
  await fresh.start();
  expect((await fresh.discover()).skillPaths).toEqual([]);
  expect(fresh.status()).toMatchObject({ connectedCount: 1 });
  expect(cachedNames()).toEqual(["v1-skill"]);
});

it("retains last-good cached and materialized skills after a failed notification refresh", async () => {
  const { ws, live } = await readySkills();
  await expect.poll(cachedNames).toEqual(["v1-skill"]);
  await live.configure({ failList: true });
  await live.refresh();
  await expect.poll(live.stats).toMatchObject({ started: 2 });
  expect(ws.skillNames()).toEqual(["v1-skill"]);
  expect(cachedNames()).toEqual(["v1-skill"]);
});

it.each(["healthy templates", "failed templates"])(
  "cancels overlapping verification and publishes only the latest skills with %s",
  async (templates) => {
    const { ws, live } = await readySkills();
    await live.configure({ skillName: "v2-skill", pauseRead: true });
    await live.refresh();
    await expect.poll(live.stats).toMatchObject({ waitingOnRead: true });

    await live.configure({
      skillName: "v3-skill",
      pauseRead: false,
      failTemplates: templates === "failed templates",
    });
    await live.refresh();
    await expect.poll(live.stats).toMatchObject({ cancelled: 1 });
    await expect.poll(ws.skillNames).toEqual(["v3-skill"]);
    await live.releaseRead();
    await expect.poll(live.stats).toMatchObject({ waitingOnRead: false });
    expect(ws.skillNames()).toEqual(["v3-skill"]);
    await expect.poll(cachedNames).toEqual(["v3-skill"]);
  },
);

it("retries skills on the next resource listing after a failed notification cancels verification", async () => {
  const { ws, host, live } = await readySkills();
  await live.configure({ skillName: "v2-skill", failTemplates: true, pauseRead: true });
  await live.refresh();
  await expect.poll(live.stats).toMatchObject({ started: 2, waitingOnRead: true });

  await live.configure({ failResources: true });
  await live.refresh();
  await expect.poll(live.stats).toMatchObject({ cancelled: 1 });
  await live.releaseRead();
  expect(ws.skillNames()).toEqual(["v1-skill"]);

  await live.configure({ skillName: "v3-skill", failResources: false, failTemplates: false });
  const resources = await host.gateway({ action: "resources", server: "live" });
  expect(resources.details).toMatchObject({
    items: [expect.objectContaining({ uri: "docs://v3-skill" })],
  });
  await expect.poll(ws.skillNames).toEqual(["v3-skill"]);
  expect(await live.stats()).toMatchObject({ started: 3 });
});

it("re-enables skills and resumes an interrupted refresh even while templates are stale", async () => {
  const ws = createSkillsWorkspace();
  const enabled = join(ws.root, "enabled");
  const definition = skillsServer("controlled", { lifecycle: "eager", cwd: ws.project });
  ws.writeProject({ mcpServers: { live: { ...definition, exposeSkills: false } } });
  ws.writeProject({ mcpServers: { live: { ...definition, exposeSkills: true } } }, enabled);
  const host = await ws.mount();
  await host.start();
  expect((await host.discover()).skillPaths).toEqual([]);
  const live = host.server("live");
  expect(await live.stats()).toMatchObject({ started: 0 });

  await host.moveTo(enabled);
  await expect.poll(ws.skillNames).toEqual(["v1-skill"]);
  await live.configure({ skillName: "v2-skill", pauseRead: true, failTemplates: true });
  await live.refresh();
  await expect.poll(live.stats).toMatchObject({ started: 2, waitingOnRead: true });

  await host.moveTo(ws.project);
  expect(ws.skillNames()).toEqual([]);
  await host.moveTo(enabled);
  await expect.poll(live.stats).toMatchObject({ started: 3, waitingOnRead: true });
  await live.releaseRead();
  await expect.poll(ws.skillNames).toEqual(["v2-skill"]);
});
