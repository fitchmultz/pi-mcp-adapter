import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { NativeWatchable } from "@earendil-works/pi-roam/v1";
import { validateMcpServerConfig } from "@earendil-works/pi-roam/v1/worker";
import { againWhen, type HeldThing, type Holding } from "@earendil-works/pi-roam/v1/worker/harness";
import type { ServerEntry } from "../config-types.ts";

const serverKind = "pi.mcp.server";
const filesKind = "pi.mcp.files";

interface HeldServer {
  readonly thing: string;
  readonly name: string;
  readonly alias: string;
  readonly transport: unknown;
}

export interface Ownership {
  readonly active: boolean;
  readonly servers: readonly HeldServer[];
  readonly machineFile: boolean;
  readonly projectFile: boolean;
}

// pi.mcp is optional. Read only live members granted by the holding, without importing its contracts.
function isMember(value: unknown): value is NativeWatchable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "value" in value &&
    "watch" in value &&
    typeof value.watch === "function"
  );
}

function snapshot(
  holding: Holding | null | undefined,
  sources: NativeWatchable<unknown>[],
): Ownership {
  function read(thing: HeldThing, name: string): unknown {
    const member: unknown = Reflect.get(thing.ref, name);
    if (!isMember(member)) {
      return undefined;
    }
    sources.push(member);
    return member.value;
  }
  function granted(thing: HeldThing, tick: string): boolean {
    sources.push(thing.ref.state);
    return (
      thing.ref.state.value.kind === "live" &&
      thing.granted.has(tick) &&
      thing.ref.granted.has(tick)
    );
  }
  const servers: HeldServer[] = [];
  for (const thing of holding?.things.get(serverKind) ?? []) {
    if (granted(thing, "use")) {
      const name = read(thing, "name");
      const alias = read(thing, "alias");
      if (typeof name === "string") {
        servers.push({
          thing: thing.thing,
          name,
          alias: typeof alias === "string" ? alias : "",
          transport: read(thing, "transport"),
        });
      }
    }
  }
  const files = holding?.things.get(filesKind)?.at(-1);
  const switches = files && granted(files, "read") ? files : undefined;
  return {
    active: true,
    servers,
    machineFile: Boolean(switches && read(switches, "machineFile") === true),
    projectFile: Boolean(switches && read(switches, "projectFile") === true),
  };
}

export const inactive: Ownership = {
  active: false,
  servers: [],
  machineFile: false,
  projectFile: false,
};

export function followOwnership(
  kinds: NativeWatchable<Readonly<Record<string, unknown>>>,
  held: NativeWatchable<Holding | null | undefined>,
  update: (ownership: Ownership) => void,
): () => void {
  let stop: (() => void) | undefined;
  function refresh(): void {
    stop?.();
    const sources: NativeWatchable<unknown>[] = [kinds, held];
    const current = Object.hasOwn(kinds.value, serverKind)
      ? snapshot(held.value, sources)
      : inactive;
    stop = againWhen(sources, (value) => value)(refresh);
    update(current);
  }
  refresh();
  return () => stop?.();
}

function urlOf({ url }: ServerEntry): string | undefined {
  return typeof url === "string" ? URL.parse(url)?.href : undefined;
}

function sameTarget(definition: ServerEntry, transport: unknown, placement: Coexistence): boolean {
  if (typeof transport !== "object" || transport === null || !("kind" in transport)) {
    return false;
  }
  if (transport.kind === "http" && "url" in transport && typeof transport.url === "string") {
    const url = urlOf(definition);
    return url !== undefined && url === URL.parse(transport.url)?.href;
  }
  return (
    placement.isLocalMachine &&
    transport.kind === "stdio" &&
    sameStdio(definition, transport, placement.cwd)
  );
}

function sameStdio(definition: ServerEntry, transport: object, cwd: string | undefined): boolean {
  if (
    !("command" in transport) ||
    typeof transport.command !== "string" ||
    transport.command !== definition.command ||
    !("args" in transport) ||
    !Array.isArray(transport.args)
  ) {
    return false;
  }
  const args: unknown[] = transport.args;
  const folder = "folder" in transport ? transport.folder : undefined;
  // A held server starts in This device's home, an adapter server in the conversation's cwd.
  const heldCwd = folder ?? ("cwd" in transport ? transport.cwd : undefined) ?? homedir();
  return (
    heldCwd === (definition.cwd ?? cwd) &&
    args.length === (definition.args?.length ?? 0) &&
    args.every((arg, i) => arg === definition.args?.[i])
  );
}

function fileEnabled(path: string, ownership: Ownership): boolean {
  return (
    (path.endsWith("/.config/pi/mcp.json") && ownership.machineFile) ||
    (path.endsWith("/.pi/mcp.json") && ownership.projectFile)
  );
}

// pi.mcp/file-config.ts applies these file-only rules after Pi's shared config validator.
function acceptsFileEntry(name: string, definition: unknown): boolean {
  const entry = validateMcpServerConfig(name, definition);
  if (
    entry.kind === "invalid" ||
    ["auth", "oauth", "headers", "runOn", "shared"].some((key) => entry.config[key] !== undefined)
  ) {
    return false;
  }
  const variable = /\$\{[^}]*\}/u;
  if (entry.kind === "http") {
    const url = new URL(entry.config.url);
    return url.username === "" && url.password === "" && !variable.test(entry.config.url);
  }
  const { command, args, cwd, env } = entry.config;
  return (
    ![command, ...(args ?? []), cwd ?? ""].some((word) => variable.test(word)) &&
    Object.entries(env ?? {}).every(
      ([key, value]) => value === `\${${key}}` || !variable.test(value),
    )
  );
}

function fileKey(name: string): string {
  return name.replace(/[^A-Za-z0-9]+/g, "_");
}

// Pi reads the original machine file. Merged provenance alone loses any name overridden
// by a project or adapter-specific layer. Keep names only, never the raw configuration.
function machineNames(text: string | undefined): Map<string, string> {
  const names = new Map<string, string>();
  if (text === undefined) {
    return names;
  }
  let file: unknown;
  try {
    file = JSON.parse(text.replace(/^\uFEFF/u, ""));
  } catch {
    return names;
  }
  if (typeof file !== "object" || file === null || !("mcpServers" in file)) {
    return names;
  }
  const entries = file.mcpServers;
  if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
    return names;
  }
  for (const [name, definition] of Object.entries(entries)) {
    const key = fileKey(name);
    if (!names.has(key) && acceptsFileEntry(name, definition)) {
      names.set(key, name);
    }
  }
  return names;
}

function localMachineNames(): Map<string, string> {
  try {
    return machineNames(readFileSync(join(homedir(), ".config", "pi", "mcp.json"), "utf8"));
  } catch {
    return new Map();
  }
}

function protectedSource(path: string): boolean {
  return (
    path.endsWith("/fitch-mcp-adapter/mcp.json") ||
    path.endsWith("/.pi/agent/mcp.json") ||
    path.endsWith("/.mcp.json")
  );
}

function part(name: string): string {
  // Roam's server name part collapses punctuation and keeps at most 30 characters.
  const value = name
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 30)
    .replace(/_$/, "");
  return value === "" ? "server" : value;
}

// pi.mcp/worker.ts gives the nearest held alias its plain part. Other holdings and
// file servers sharing that part use pi.mcp/code-mode-tools.ts's expanding hash.
function nativeNames(servers: readonly HeldServer[], files: Iterable<string>): Set<string> {
  const held = servers.map(({ name, alias, thing }) => ({
    plain: part(alias === "" ? name : alias),
    thing,
  }));
  const nearest = new Map(held.map(({ plain, thing }) => [plain, thing]));
  const taken = new Set(nearest.keys());
  function reserveHash(plain: string, seed: string): void {
    const hash = createHash("sha256").update(seed).digest("hex");
    let length = 6;
    while (taken.has(`${plain}_${hash.slice(0, length)}`)) {
      length += 2;
    }
    taken.add(`${plain}_${hash.slice(0, length)}`);
  }
  for (const { plain, thing } of held) {
    if (nearest.get(plain) !== thing) {
      reserveHash(plain, thing);
    }
  }
  const parts = new Set(Array.from(files, part));
  const shared = [...parts].filter((plain) => taken.has(plain));
  for (const plain of parts) {
    taken.add(plain);
  }
  for (const plain of shared) {
    reserveHash(plain, `file:${plain}`);
  }
  return taken;
}

export class Coexistence {
  ownership: Ownership = inactive;
  cwd: string | undefined;
  isLocalMachine = false;
  readonly #specific: (entry: ServerEntry) => boolean;
  #machineId: string | undefined;
  #machineNames: { machineId: string; names: ReadonlyMap<string, string> } | undefined;
  #fileNames = new Map<string, string>();
  readonly #managed = new Set<string>();
  #aliases: Map<string, string> | undefined;
  #definitions: Readonly<Record<string, ServerEntry>> = {};

  constructor(specific: (entry: ServerEntry) => boolean) {
    this.#specific = specific;
  }

  setMachineId(machineId: string | undefined): void {
    if (machineId !== this.#machineId) {
      this.#machineId = machineId;
      this.#machineNames = undefined;
      this.#fileNames.clear();
      this.#managed.clear();
      this.#aliases = undefined;
      this.#definitions = {};
    }
  }

  observeMachineFile(machineId: string, path: string, text: string | undefined): void {
    if (
      machineId === this.#machineId &&
      this.ownership.machineFile &&
      path.replaceAll("\\", "/").endsWith("/.config/pi/mcp.json")
    ) {
      this.#machineNames = { machineId, names: machineNames(text) };
    }
  }

  readonly shouldManageServer = (
    name: string,
    definition: ServerEntry,
    source: string | undefined,
    definitions: Readonly<Record<string, ServerEntry>> = { [name]: definition },
  ): boolean => {
    if (definitions !== this.#definitions) {
      this.#definitions = definitions;
      const { active, machineFile } = this.ownership;
      this.#fileNames.clear();
      if (active && machineFile) {
        if (this.#machineNames && this.#machineNames.machineId === this.#machineId) {
          this.#fileNames = new Map(this.#machineNames.names);
        } else if (this.isLocalMachine) {
          this.#fileNames = localMachineNames();
        }
      }
      this.#managed.clear();
    }
    this.#aliases = undefined;
    const manage = this.#manage(name, definition, source);
    if (manage) {
      this.#managed.add(name);
    } else {
      this.#managed.delete(name);
    }
    return manage;
  };

  #manage(name: string, definition: ServerEntry, source: string | undefined): boolean {
    const { ownership } = this;
    if (!ownership.active) {
      return true;
    }
    const path = source?.replaceAll("\\", "/") ?? "";
    if (protectedSource(path)) {
      return true;
    }
    const config = { ...definition };
    if (typeof definition.command === "string") {
      // The file supports cwd; held transports check the actual folder in sameStdio.
      delete config.cwd;
    }
    if (fileEnabled(path, ownership)) {
      const key = fileKey(name);
      const first = this.#fileNames.get(key);
      if ((first !== undefined && first !== name) || !acceptsFileEntry(name, definition)) {
        return true;
      }
      // pi.mcp ignores unknown adapter options, so reserve its name even if we also run it.
      this.#fileNames.set(key, name);
      if (typeof definition.command === "string") {
        delete config.env;
      }
      return this.#specific(config);
    }
    if (this.#specific(config)) {
      return true;
    }
    return !ownership.servers.some(
      (server) =>
        (name === server.name || name === server.alias) &&
        sameTarget(definition, server.transport, this),
    );
  }

  readonly resolveServerNamespace = (name: string): string | undefined => {
    if (!this.ownership.active) {
      return undefined;
    }
    if (!this.#aliases) {
      this.#aliases = new Map();
      const reserved = nativeNames(this.ownership.servers, this.#fileNames.values());
      const segment = (key: string): string => key.replace(/[^A-Za-z0-9_]/g, "_");
      const names = [...this.#managed].sort();
      const taken = new Set([...reserved, ...names.map(segment)]);
      for (const key of names) {
        if (reserved.has(segment(key)) || reserved.has(part(key))) {
          let candidate = `${part(key)}_adapter`;
          for (let i = 2; taken.has(segment(candidate)); i++) {
            candidate = `adapter${i}_${part(key)}`;
          }
          taken.add(segment(candidate));
          this.#aliases.set(key, candidate);
        }
      }
    }
    return this.#aliases.get(name);
  };
}
