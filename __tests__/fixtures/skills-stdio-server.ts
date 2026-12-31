import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import {
  SkillsExtension,
  memorySkillFiles,
  skillEntry,
  type Skill,
  type SkillReadResult,
} from "@modelcontextprotocol/server/ext/skills";
import { z } from "zod";

const mode = process.argv[2] ?? "valid";
function createServer(extensions: SkillsExtension[]): McpServer {
  const mcp = new McpServer({ name: `skills-${mode}`, version: "1.0.0" }, { extensions });

  mcp.registerTool(
    "ping",
    {
      description: "Health ping tool",
      inputSchema: z.object({}),
    },
    async () => ({ content: [{ type: "text" as const, text: `pong:${mode}` }] }),
  );

  return mcp;
}

async function buildServer(selectedMode: string): Promise<McpServer> {
  if (selectedMode === "no-skills") {
    return createServer([]);
  }
  if (selectedMode === "valid") {
    const catalog = await SkillsExtension.load(
      memorySkillFiles({
        "alpha-skill/SKILL.md":
          "---\nname: alpha-skill\ndescription: Alpha verified skill.\n---\nRead references/guide.md.\n",
        "alpha-skill/references/guide.md": "# Alpha Guide\nUse verified skills.\n",
        "beta-skill/SKILL.md":
          "---\nname: beta-skill\ndescription: Beta verified skill.\n---\nBeta steps.\n",
      }),
    );
    return createServer([catalog]);
  }
  if (selectedMode === "updated") {
    const catalog = await SkillsExtension.load(
      memorySkillFiles({
        "gamma-skill/SKILL.md":
          "---\nname: gamma-skill\ndescription: Gamma updated skill.\n---\nGamma steps.\n",
      }),
    );
    return createServer([catalog]);
  }
  if (selectedMode === "controlled") {
    return buildControlledServer();
  }
  return createServer([await buildMixedSkillsExtension()]);
}

async function buildControlledServer(): Promise<McpServer> {
  const entries = new Map<string, { skill: Skill; text: string }>();
  const reference = "Verified reference for the controlled skill.\n";
  for (const name of ["v1-skill", "v2-skill", "v3-skill"]) {
    const text = `---\nname: ${name}\ndescription: ${name} desc.\n---\nBody for ${name}.\n`;
    const skill = await skillEntry(name, {
      "SKILL.md": text,
      "references/guide.md": reference,
    });
    entries.set(name, { skill, text });
  }
  let readGate = Promise.withResolvers<undefined>();
  let readsPaused = process.env["PI_MCP_TEST_PAUSE_SKILL_READ"] === "1";
  let waitingReads = 0;
  let cancelled = 0;
  let tamperReference = false;
  let currentName = "v1-skill";
  let failList = process.env["PI_MCP_TEST_FAIL_SKILLS_LIST"] === "1";
  let failResources = false;
  let failTemplates = false;
  let started = 0;

  const skills = new SkillsExtension({
    source: {
      list: async () => {
        started += 1;
        if (failList) {
          throw new Error("transient skills/list outage");
        }
        const entry = entries.get(currentName);
        return { skills: entry ? [entry.skill] : [] };
      },
      get: async (uri) => [...entries.values()].find((item) => item.skill.uri === uri)?.skill,
      read: async (uri, ctx) => {
        if (uri.endsWith("/references/guide.md")) {
          if (readsPaused) {
            const { signal } = ctx.mcpReq;
            const onAbort = () => {
              cancelled += 1;
            };
            waitingReads += 1;
            signal.addEventListener("abort", onAbort, { once: true });
            try {
              await readGate.promise;
            } finally {
              signal.removeEventListener("abort", onAbort);
              waitingReads -= 1;
            }
          }
          return {
            text: tamperReference ? reference.replace("Verified", "Tampered") : reference,
            mimeType: "text/markdown",
          };
        }
        const hit = [...entries.values()].find((item) => item.skill.uri === uri);
        return hit ? { text: hit.text, mimeType: "text/markdown" } : undefined;
      },
    },
  });
  const server = createServer([skills]);
  server.server.registerCapabilities({ resources: { listChanged: true } });
  server.server.setRequestHandler("resources/list", () => {
    if (failResources) {
      throw new Error("transient resources/list outage");
    }
    return { resources: [{ name: currentName, uri: `docs://${currentName}` }] };
  });
  server.server.setRequestHandler("resources/templates/list", () => {
    if (failTemplates) {
      throw new Error("transient resources/templates/list outage");
    }
    return { resourceTemplates: [] };
  });

  server.registerTool(
    "set_refresh_mode",
    {
      description: "Configure skills refresh test state",
      inputSchema: z.object({
        failList: z.boolean().optional(),
        failResources: z.boolean().optional(),
        failTemplates: z.boolean().optional(),
        skillName: z.string().optional(),
        pauseRead: z.boolean().optional(),
        tamperReference: z.boolean().optional(),
      }),
    },
    async (args) => {
      if (args.failList !== undefined) {
        failList = args.failList;
      }
      if (args.failResources !== undefined) {
        failResources = args.failResources;
      }
      if (args.failTemplates !== undefined) {
        failTemplates = args.failTemplates;
      }
      if (args.skillName !== undefined) {
        currentName = args.skillName;
      }
      if (args.pauseRead !== undefined) {
        readsPaused = args.pauseRead;
        if (readsPaused) {
          readGate = Promise.withResolvers<undefined>();
        }
      }
      if (args.tamperReference !== undefined) {
        tamperReference = args.tamperReference;
      }
      return { content: [{ type: "text" as const, text: "ok" }] };
    },
  );
  server.registerTool(
    "emit_list_changed",
    { description: "Emit resources/list_changed" },
    async () => {
      await server.server.sendResourceListChanged();
      return { content: [{ type: "text" as const, text: "emitted" }] };
    },
  );
  server.registerTool(
    "get_refresh_stats",
    { description: "Read list_changed stats" },
    async () => ({
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ started, waitingOnRead: waitingReads > 0, cancelled }),
        },
      ],
    }),
  );
  server.registerTool(
    "release_skill_read",
    { description: "Release the paused skill resource read" },
    async () => {
      readsPaused = false;
      readGate.resolve(undefined);
      return { content: [{ type: "text" as const, text: "released" }] };
    },
  );
  return server;
}

interface MixedSkillsData {
  readonly validSkill: Skill;
  readonly validMain: string;
  readonly validNote: string;
  readonly tamperedSkill: Skill;
  readonly badResSkill: Skill;
  readonly badResMain: string;
  readonly escapeSkill: Skill;
}

async function buildMixedSkillsExtension(): Promise<SkillsExtension> {
  const validMain =
    "---\nname: valid-skill\ndescription: Valid skill.\n---\nRead references/note.md.\n";
  const validNote = "verified reference note\n";
  const validSkill = await skillEntry("valid-skill", {
    "SKILL.md": validMain,
    "references/note.md": validNote,
  });

  const dynamicSkill: Skill = {
    ...(await skillEntry("dynamic-skill", {
      "SKILL.md": "---\nname: dynamic-skill\ndescription: Dynamic skill.\n---\nDynamic\n",
    })),
    resources: "dynamic",
  };

  const tamperedSkill = await skillEntry("tampered-skill", {
    "SKILL.md": "---\nname: tampered-skill\ndescription: Tampered skill.\n---\nOriginal text\n",
  });

  const badResMain =
    "---\nname: bad-resource-skill\ndescription: Bad resource digest.\n---\nRead ref.\n";
  const badResSkill = await skillEntry("bad-resource-skill", {
    "SKILL.md": badResMain,
    "references/extra.md": "original resource text\n",
  });

  const escapeBase = await skillEntry("escape-skill", {
    "SKILL.md": "---\nname: escape-skill\ndescription: Escape name.\n---\nEscape\n",
  });
  const escapeSkill: Skill = {
    ...escapeBase,
    frontmatter: { ...escapeBase.frontmatter, name: "../escape-skill" },
  };

  const allSkills: Skill[] = [validSkill, dynamicSkill, tamperedSkill, badResSkill, escapeSkill];
  const skillsByUri = new Map<string, Skill>(allSkills.map((entry) => [entry.uri, entry]));
  const filesByUri = buildMixedFileMap({
    validSkill,
    validMain,
    validNote,
    tamperedSkill,
    badResSkill,
    badResMain,
    escapeSkill,
  });

  return new SkillsExtension({
    source: {
      list: async () => ({ skills: allSkills }),
      get: async (uri) => skillsByUri.get(uri),
      read: async (uri) => filesByUri.get(uri),
    },
  });
}

function findResourceUri(skill: Skill, suffix: string): string | undefined {
  if (!Array.isArray(skill.resources)) {
    return undefined;
  }
  return skill.resources.find((entry) => entry.uri.endsWith(suffix))?.uri;
}

function buildMixedFileMap(input: MixedSkillsData): Map<string, SkillReadResult> {
  const validNoteUri = findResourceUri(input.validSkill, "references/note.md");
  const badResChildUri = findResourceUri(input.badResSkill, "references/extra.md");
  const files = new Map<string, SkillReadResult>([
    [input.validSkill.uri, { text: input.validMain, mimeType: "text/markdown" }],
    [
      input.tamperedSkill.uri,
      {
        text: "---\nname: tampered-skill\ndescription: Tampered skill.\n---\nTAMPERED\n",
        mimeType: "text/markdown",
      },
    ],
    [input.badResSkill.uri, { text: input.badResMain, mimeType: "text/markdown" }],
    [
      input.escapeSkill.uri,
      {
        text: "---\nname: ../escape-skill\ndescription: Escape name.\n---\nEscape\n",
        mimeType: "text/markdown",
      },
    ],
  ]);
  if (validNoteUri !== undefined) {
    files.set(validNoteUri, { text: input.validNote, mimeType: "text/markdown" });
  }
  if (badResChildUri !== undefined) {
    files.set(badResChildUri, { text: "TAMPERED RESOURCE", mimeType: "text/markdown" });
  }
  return files;
}

const mcp = await buildServer(mode);
await mcp.connect(new StdioServerTransport());
