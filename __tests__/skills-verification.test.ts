import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { expect, it, onTestFinished, vi } from "vitest";
import { logger } from "../logger.ts";
import { materializeVerifiedSkills } from "../mcp-skills-fs.ts";
import { discoverServerSkills } from "../mcp-skills.ts";
import type { MetadataListChangedListener } from "../server-connection.ts";
import { McpServerManager } from "../server-manager.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import { createSkillsWorkspace } from "./fixtures/skills-workspace.ts";

async function connect(server: McpServer) {
  const client = new Client({ name: "skills-test-client", version: "1" });
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(remote), client.connect(local)]);
  return client;
}

const skillDoc = (name: string) => `---\nname: ${name}\ndescription: Test skill.\n---\nBody.\n`;
const serverInfo = { name: "skills-test-server", version: "1" };

it("rejects a SKILL.md larger than the entire bundle limit", async () => {
  const body = skillDoc("oversized") + "a".repeat(16 * 1024 * 1024);
  const skill = await skillEntry("oversized", { "SKILL.md": body });
  const skills = new SkillsExtension({
    source: {
      list: async () => ({ skills: [skill] }),
      get: async (uri) => (uri === skill.uri ? skill : undefined),
      read: async (uri) => (uri === skill.uri ? { text: body } : undefined),
    },
  });
  const client = await connect(new McpServer(serverInfo, { extensions: [skills] }));
  await expect(
    discoverServerSkills({ serverName: "live", client, exposeSkills: true }),
  ).resolves.toEqual({ supported: true, rejectedCount: 1, skills: [] });
});

it.each([1, 2_000])(
  "rejects skill path collisions at depth %i while keeping valid siblings",
  async (depth) => {
    const parent = "d/".repeat(depth - 1);
    const catalog = {
      "file-first": { [`${parent}References`]: "file", [`${parent}references/guide.md`]: "nested" },
      "dir-first": { [`${parent}References/guide.md`]: "nested", [`${parent}references`]: "file" },
      "main-is-file": { "skill.md/nested": "nested" },
      good: { "refs/one.md": "one", "refs/two.md": "two" },
    };
    const rows = await Promise.all(
      Object.entries(catalog).map(async ([name, refs]) => {
        const files = { "SKILL.md": skillDoc(name), ...refs };
        const skill = await skillEntry(name, files);
        const root = skill.uri.slice(0, -"SKILL.md".length);
        return {
          skill,
          files: Object.entries(files).map(([path, text]) => [`${root}${path}`, text] as const),
        };
      }),
    );
    const contents = new Map(rows.flatMap(({ files }) => files));
    const skills = new SkillsExtension({
      source: {
        list: async () => ({ skills: rows.map(({ skill }) => skill) }),
        get: async (uri) => rows.find(({ skill }) => skill.uri === uri)?.skill,
        read: async (uri) => {
          const text = contents.get(uri);
          return text === undefined ? undefined : { text, mimeType: "text/markdown" };
        },
      },
    });
    const ws = createSkillsWorkspace();
    const client = await connect(new McpServer(serverInfo, { extensions: [skills] }));
    const result = await discoverServerSkills({ serverName: "live", client, exposeSkills: true });
    expect(result.rejectedCount).toBe(3);
    expect(result.skills.map(({ dirName }) => dirName)).toEqual(["good"]);
    const { paths } = materializeVerifiedSkills({
      agentDir: ws.agentDir,
      runtimeId: "runtime",
      serverName: "live",
      bundles: result.skills,
    });
    expect(readFileSync(join(requireValue(paths[0]), "refs", "two.md"), "utf8")).toBe("two");
  },
);

it.each([
  { failure: "MethodNotFound", result: { supported: false, skills: [], rejectedCount: 0 } },
  {
    failure: "backend outage",
    result: { supported: true, failed: true, skills: [], rejectedCount: 1 },
  },
])("handles a skills/list $failure quietly", async ({ failure, result }) => {
  const extensions =
    failure === "backend outage"
      ? [
          new SkillsExtension({
            source: {
              list: async () => {
                throw new Error("skills backend unavailable");
              },
              get: async () => undefined,
              read: async () => undefined,
            },
          }),
        ]
      : [];
  const server = new McpServer(serverInfo, { extensions });
  if (extensions.length === 0) {
    server.server.registerCapabilities({
      extensions: { "io.modelcontextprotocol/skills": {} },
    });
  }
  const client = await connect(server);
  const warn = vi.spyOn(logger, "warn");
  try {
    await expect(
      discoverServerSkills({ serverName: "live", client, exposeSkills: true }),
    ).resolves.toEqual(result);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

it("cancels a transport-level skill read when its connection retires", async () => {
  const body = skillDoc("live");
  const skill = await skillEntry("live", { "SKILL.md": body });
  const reading = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<undefined>();
  const finished = Promise.withResolvers<undefined>();
  let pause = false;
  const skills = new SkillsExtension({
    source: {
      list: async () => ({ skills: [skill] }),
      get: async (uri) => (uri === skill.uri ? skill : undefined),
      read: async (_uri, ctx) => {
        if (pause) {
          reading.resolve(ctx.mcpReq.signal);
          await release.promise;
          finished.resolve(undefined);
        }
        return { text: body };
      },
    },
  });
  const server = new McpServer(serverInfo, { extensions: [skills] });
  server.server.registerCapabilities({ resources: { listChanged: true } });
  server.server.setRequestHandler("resources/list", () => ({ resources: [] }));
  server.server.setRequestHandler("resources/templates/list", () => ({ resourceTemplates: [] }));
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const manager = new McpServerManager();
  manager.setTransportHooks({ createStdioTransport: () => local });
  const published = vi.fn<MetadataListChangedListener>();
  manager.setMetadataListChangedListener(published);
  try {
    await server.connect(remote);
    await manager.connect("live", { command: "skills-test" });
    await manager.waitForSkills(["live"]);
    pause = true;
    await server.server.sendResourceListChanged();
    const signal = await reading.promise;
    published.mockClear();

    const closing = manager.close("live", "disconnect");
    await expect.poll(() => signal.aborted).toBe(true);
    release.resolve(undefined);
    await finished.promise;
    await closing;
    expect(published).not.toHaveBeenCalled();
  } finally {
    release.resolve(undefined);
    await Promise.allSettled([manager.closeAll(), server.close()]);
  }
});
