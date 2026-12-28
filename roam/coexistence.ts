import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, resolve } from "node:path";
import type { NativeWatchable } from "@earendil-works/pi-roam/v1";
import { validateMcpServerConfig } from "@earendil-works/pi-roam/v1/worker";
import { againWhen, type HeldThing, type Holding } from "@earendil-works/pi-roam/v1/worker/harness";
import type { ServerEntry } from "../config-types.ts";
import { isNativeOverrideEntry, nativeTimeoutProtocol } from "./native-config.ts";

const serverKind = "pi.mcp.server";
const filesKind = "pi.mcp.files";

function expandHomePath(value: string): string {
  if (value === "~") {
    return homedir();
  }
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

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

export interface NativeFileText {
  readonly source: "machine" | "project";
  readonly text: string | undefined;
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

type PairState = "live" | "loading" | "gone";

function pairState(holding: Holding): PairState {
  const here = holding.here.state.value.kind;
  const agent = holding.agent.state.value.kind;
  if (here === "live" && agent === "live") {
    return "live";
  }
  return (here === "live" || here === "loading") && (agent === "live" || agent === "loading")
    ? "loading"
    : "gone";
}

export function followOwnership(
  kinds: NativeWatchable<Readonly<Record<string, unknown>>>,
  held: NativeWatchable<Holding | null | undefined>,
  update: (ownership: Ownership) => void,
): () => void {
  let stop: (() => void) | undefined;
  let applied: Holding | undefined;

  function usable(holding: Holding): boolean {
    return pairState(holding) !== "gone";
  }

  function refresh(): void {
    stop?.();
    const sources: NativeWatchable<unknown>[] = [kinds, held];
    const candidate = held.value ?? undefined;
    const previous = applied;
    let chosen: Holding | undefined;
    if (candidate !== undefined && pairState(candidate) === "live") {
      chosen = candidate;
    } else if (previous !== undefined && usable(previous)) {
      chosen = previous;
    }
    applied = chosen;
    if (candidate !== undefined && pairState(candidate) !== "gone") {
      sources.push(candidate.here.state, candidate.agent.state);
    }
    if (chosen !== undefined && chosen !== candidate) {
      sources.push(chosen.here.state, chosen.agent.state);
    }
    const current = Object.hasOwn(kinds.value, serverKind) ? snapshot(chosen, sources) : inactive;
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
  let folder: string | undefined;
  if ("folder" in transport && typeof transport.folder === "string") {
    folder = transport.folder;
  } else if ("cwd" in transport && typeof transport.cwd === "string") {
    folder = transport.cwd;
  }
  // A held server starts in This device's home, an adapter server in the conversation's cwd.
  const heldCwd = localDirectory(folder, homedir()) ?? homedir();
  const configuredCwd = localDirectory(definition.cwd, cwd);
  return (
    heldCwd === configuredCwd &&
    args.length === (definition.args?.length ?? 0) &&
    args.every((arg, i) => arg === definition.args?.[i])
  );
}

function localDirectory(value: string | undefined, base: string | undefined): string | undefined {
  if (value === undefined || value === "") {
    return base === undefined ? undefined : resolve(base);
  }
  const expanded = expandHomePath(value);
  if (isAbsolute(expanded)) {
    return resolve(expanded);
  }
  return base === undefined ? expanded : resolve(base, expanded);
}

function normalizedPath(path: string): string {
  return path.replaceAll("\\", "/");
}

function sameProjectFile(path: string, cwd: string | undefined): boolean {
  return (
    cwd !== undefined && normalizedPath(path) === posix.join(normalizedPath(cwd), ".pi", "mcp.json")
  );
}

function fileEnabled(path: string, ownership: Ownership, cwd: string | undefined): boolean {
  const normalized = normalizedPath(path);
  return (
    (normalized.endsWith("/.config/pi/mcp.json") && ownership.machineFile) ||
    (sameProjectFile(normalized, cwd) && ownership.projectFile)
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

function sourceDerivedSettingMatches(
  configValue: number | string | undefined,
  sourceEntry: NativeFileEntry | undefined,
  machineEntry: NativeFileEntry | undefined,
  field: "requestTimeoutMs" | "protocolVersion",
): boolean {
  const sourceExplicit =
    field === "requestTimeoutMs"
      ? sourceEntry?.explicitRequestTimeoutMs
      : sourceEntry?.explicitProtocolVersion;
  const sourceDerived = sourceEntry?.derived[field];
  if (sourceExplicit === true || sourceDerived !== undefined) {
    return sourceExplicit !== true && sourceDerived !== undefined && configValue === sourceDerived;
  }
  const machineExplicit =
    field === "requestTimeoutMs"
      ? machineEntry?.explicitRequestTimeoutMs
      : machineEntry?.explicitProtocolVersion;
  return (
    machineExplicit !== true &&
    machineEntry?.derived[field] !== undefined &&
    configValue === machineEntry.derived[field]
  );
}

function removeNativeDerivedSettings(
  config: ServerEntry,
  sourceEntry: NativeFileEntry | undefined,
  machineEntry: NativeFileEntry | undefined,
): void {
  // Roam still owns the machine transport when a project's only changes are
  // native policy. Local and remote discovery normalize exposure differently.
  if (sourceEntry?.override === true && (sourceEntry.exposure || sourceEntry.toolExposure)) {
    delete config.toolExposure;
    if (
      sourceEntry.exposure &&
      machineEntry?.explicitDirectTools !== true &&
      typeof config.directTools === "boolean"
    ) {
      delete config.directTools;
    }
  }
  // Roam's file client applies native timeout and protocol itself. Explicit adapter
  // fields and higher-precedence overrides remain adapter-specific.
  if (
    sourceDerivedSettingMatches(
      config.requestTimeoutMs,
      sourceEntry,
      machineEntry,
      "requestTimeoutMs",
    )
  ) {
    delete config.requestTimeoutMs;
  }
  if (
    sourceDerivedSettingMatches(
      config.protocolVersion,
      sourceEntry,
      machineEntry,
      "protocolVersion",
    )
  ) {
    delete config.protocolVersion;
  }
}

function fileKey(name: string): string {
  return name.replace(/[^A-Za-z0-9]+/g, "_");
}

interface NativeFile {
  readonly accepted: boolean;
  readonly names: Map<string, string>;
  readonly entries: ReadonlyMap<string, NativeFileEntry>;
}

interface NativeFileEntry {
  readonly derived: ReturnType<typeof nativeTimeoutProtocol>;
  readonly explicitRequestTimeoutMs: boolean;
  readonly explicitProtocolVersion: boolean;
  readonly override: boolean;
  readonly exposure: boolean;
  readonly toolExposure: boolean;
  readonly explicitDirectTools: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Pi reads the original machine file. Merged provenance alone loses any name overridden
// by a project or adapter-specific layer. Keep names and native-derived settings only.
function nativeFile(text: string): NativeFile {
  const names = new Map<string, string>();
  const entries = new Map<string, NativeFileEntry>();
  const json = text.replace(/^\uFEFF/u, "");
  if (json.trim() === "") {
    return { accepted: true, names, entries };
  }
  let file: unknown;
  try {
    file = JSON.parse(json);
  } catch {
    return { accepted: false, names, entries };
  }
  if (!isRecord(file)) {
    return { accepted: false, names, entries };
  }
  const servers = file.mcpServers;
  if (servers === undefined) {
    return { accepted: true, names, entries };
  }
  if (!isRecord(servers)) {
    return { accepted: false, names, entries };
  }
  for (const [name, definition] of Object.entries(servers)) {
    const key = fileKey(name);
    if (!names.has(key) && acceptsFileEntry(name, definition)) {
      names.set(key, name);
    }
    if (isRecord(definition)) {
      entries.set(name, {
        derived: nativeTimeoutProtocol(definition),
        explicitRequestTimeoutMs: Object.hasOwn(definition, "requestTimeoutMs"),
        explicitProtocolVersion: Object.hasOwn(definition, "protocolVersion"),
        override: isNativeOverrideEntry(definition),
        exposure: definition.exposure !== undefined,
        toolExposure: definition.toolExposure !== undefined,
        explicitDirectTools: definition.directTools !== undefined,
      });
    }
  }
  return { accepted: true, names, entries };
}

function observedNativeFile(text: string | undefined): NativeFile {
  return text === undefined
    ? { accepted: true, names: new Map(), entries: new Map() }
    : nativeFile(text);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function localMachineFile(): NativeFile {
  try {
    return nativeFile(readFileSync(join(homedir(), ".config", "pi", "mcp.json"), "utf8"));
  } catch (error: unknown) {
    return { accepted: isMissingFileError(error), names: new Map(), entries: new Map() };
  }
}

function localProjectFile(path: string): NativeFile {
  try {
    return nativeFile(readFileSync(path, "utf8"));
  } catch {
    return { accepted: true, names: new Map(), entries: new Map() };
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
  #machineNative: { machineId: string; file: NativeFile } | undefined;
  #localMachine: NativeFile | undefined;
  readonly #projectFiles = new Map<string, NativeFile>();
  readonly #localProjectFiles = new Map<string, NativeFile>();
  #nativeFiles: readonly NativeFileText[] = [];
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
      this.#machineNative = undefined;
      this.#localMachine = undefined;
      this.#projectFiles.clear();
      this.#localProjectFiles.clear();
      this.#nativeFiles = [];
      this.#fileNames.clear();
      this.#managed.clear();
      this.#aliases = undefined;
      this.#definitions = {};
    }
  }

  observeMachineFile(machineId: string, path: string, text: string | undefined): void {
    if (machineId !== this.#machineId) {
      return;
    }
    const normalized = normalizedPath(path);
    const file = observedNativeFile(text);
    if (normalized.endsWith("/.config/pi/mcp.json")) {
      this.#machineNative = { machineId, file };
    } else if (normalized.endsWith("/.pi/mcp.json")) {
      this.#projectFiles.set(normalized, file);
    }
  }

  setNativeFiles(files: readonly NativeFileText[]): void {
    this.#nativeFiles = files;
    this.#localProjectFiles.clear();
    this.#aliases = undefined;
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
      this.#localMachine = undefined;
      this.#localProjectFiles.clear();
      if (active && machineFile) {
        if (this.#machineNative && this.#machineNative.machineId === this.#machineId) {
          this.#fileNames = new Map(this.#machineNative.file.names);
        } else if (this.isLocalMachine) {
          const file = localMachineFile();
          this.#fileNames = new Map(file.names);
          this.#localMachine = file;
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
    if (fileEnabled(path, ownership, this.cwd)) {
      return this.#manageNativeFile(name, definition, config, path);
    }
    if (this.#specific(config)) {
      return true;
    }
    return !this.#overlapsHeldServer(name, definition);
  }

  #overlapsHeldServer(name: string, definition: ServerEntry): boolean {
    return this.ownership.servers.some(
      (server) =>
        (name === server.name || name === server.alias) &&
        sameTarget(definition, server.transport, this),
    );
  }

  #manageNativeFile(
    name: string,
    definition: ServerEntry,
    config: ServerEntry,
    path: string,
  ): boolean {
    const native = this.#nativeFile(path);
    if (native !== undefined && !native.accepted) {
      return true;
    }
    const key = fileKey(name);
    if (!this.#nativeSuppliesTransport(name, key, native, path)) {
      return true;
    }
    const first = this.#fileNames.get(key);
    if ((first !== undefined && first !== name) || !acceptsFileEntry(name, definition)) {
      return true;
    }
    // pi.mcp ignores unknown adapter options, so reserve its name even if we also run it.
    this.#fileNames.set(key, name);
    if (typeof definition.command === "string") {
      delete config.env;
    }
    const machineEntry =
      sameProjectFile(path, this.cwd) && this.ownership.machineFile
        ? this.#machineNativeFile()?.entries.get(name)
        : undefined;
    removeNativeDerivedSettings(config, native?.entries.get(name), machineEntry);
    return this.#specific(config);
  }

  #nativeSuppliesTransport(
    name: string,
    key: string,
    native: NativeFile | undefined,
    path: string,
  ): boolean {
    if (native?.names.get(key) === name) {
      return true;
    }
    return (
      native?.entries.get(name)?.override === true &&
      sameProjectFile(path, this.cwd) &&
      this.ownership.machineFile &&
      this.#machineNativeFile()?.names.get(key) === name
    );
  }

  #machineNativeFile(): NativeFile | undefined {
    if (this.#machineNative !== undefined && this.#machineNative.machineId === this.#machineId) {
      return this.#machineNative.file;
    }
    if (!this.isLocalMachine) {
      return undefined;
    }
    this.#localMachine ??= localMachineFile();
    return this.#localMachine;
  }

  #nativeFile(path: string): NativeFile | undefined {
    const normalized = normalizedPath(path);
    if (normalized.endsWith("/.config/pi/mcp.json")) {
      return this.#machineNativeFile();
    }
    if (normalized.endsWith("/.pi/mcp.json")) {
      const observed = this.#projectFiles.get(normalized);
      if (observed !== undefined) {
        return observed;
      }
      if (this.isLocalMachine) {
        let file = this.#localProjectFiles.get(normalized);
        if (file === undefined) {
          file = localProjectFile(normalized);
          this.#localProjectFiles.set(normalized, file);
        }
        return file;
      }
    }
    return undefined;
  }

  #locationFileNames(): string[] {
    const names: string[] = [];
    for (const file of this.#nativeFiles) {
      if (file.source === "machine" ? !this.ownership.machineFile : !this.ownership.projectFile) {
        continue;
      }
      if (file.text === undefined) {
        continue;
      }
      names.push(...nativeFile(file.text).names.values());
    }
    return names;
  }

  readonly resolveServerNamespace = (name: string): string | undefined => {
    if (!this.ownership.active) {
      return undefined;
    }
    if (!this.#aliases) {
      this.#aliases = new Map();
      const reserved = nativeNames(this.ownership.servers, [
        ...this.#fileNames.values(),
        ...this.#locationFileNames(),
      ]);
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
