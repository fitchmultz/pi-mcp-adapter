import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, resolve } from "node:path";
import {
  BACKGROUND_CONTEXT,
  type NativeWatchable,
  reportError,
  withCancel,
} from "@earendil-works/pi-roam/v1";
import { validateMcpServerConfig } from "@earendil-works/pi-roam/v1/worker";
import type { HeldThing, Holding } from "@earendil-works/pi-roam/v1/worker/harness";
import type { ServerEntry } from "../config-types.ts";
import type { DurableConfigScope } from "../durable-types.ts";
import { nativeTimeoutProtocol } from "./native-config.ts";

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
  readonly unreadable?: boolean;
  readonly machine?: string;
  readonly folder?: string;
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
    const kind = thing.ref.state.value.kind;
    if (kind !== "ended") {
      sources.push(thing.ref.state);
    }
    return kind === "live" && thing.granted.has(tick) && thing.ref.granted.has(tick);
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

type RefreshTrigger = "initial" | "value" | "closed";

function isEndedRefState(value: unknown): boolean {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === "ended";
}

function watchChanges(
  sources: readonly NativeWatchable<unknown>[],
  closed: WeakMap<NativeWatchable<unknown>, unknown>,
  trigger: RefreshTrigger,
  refresh: (reason: RefreshTrigger) => void,
): () => void {
  const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
  let stopped = false;
  const changed = (reason: RefreshTrigger): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    refresh(reason);
  };
  const watch = async (source: NativeWatchable<unknown>): Promise<void> => {
    const given = source.value;
    const handle = await source.watch(context);
    if (stopped) {
      await handle.stop();
      return;
    }
    void handle.closed
      .then(() => {
        if (stopped) {
          return;
        }
        closed.set(source, given);
        changed("closed");
      })
      .catch((error: unknown) => {
        reportError("fitch-mcp-adapter: ownership refresh", error, BACKGROUND_CONTEXT);
      });
    try {
      handle.start(async (call) => {
        if (stopped || call.kind !== "value" || call.value === given) {
          return;
        }
        changed("value");
      });
    } catch {
      // The watch ended while attaching; `closed` reports it.
    }
  };
  const watched = new Set<NativeWatchable<unknown>>();
  for (const source of sources) {
    if (watched.has(source) || isEndedRefState(source.value)) {
      continue;
    }
    if (closed.has(source)) {
      if (trigger !== "value" && Object.is(closed.get(source), source.value)) {
        continue;
      }
      closed.delete(source);
    }
    watched.add(source);
    watch(source).catch((error: unknown) => {
      if (!stopped && context.abortSignal?.aborted !== true) {
        reportError("fitch-mcp-adapter: ownership watch", error, BACKGROUND_CONTEXT);
      }
    });
  }
  return () => {
    stopped = true;
    cancel("the ownership changed");
  };
}

export function followOwnership(
  kinds: NativeWatchable<Readonly<Record<string, unknown>>>,
  held: NativeWatchable<Holding | null | undefined>,
  update: (ownership: Ownership) => void,
): () => void {
  let stop: (() => void) | undefined;
  let applied: Holding | undefined;
  const closed = new WeakMap<NativeWatchable<unknown>, unknown>();

  function usable(holding: Holding): boolean {
    return pairState(holding) !== "gone";
  }

  function refresh(trigger: RefreshTrigger): void {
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
    stop = watchChanges(sources, closed, trigger, refresh);
    update(current);
  }
  refresh("initial");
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

function fileEnv(env: unknown): Record<string, string> {
  if (!isRecord(env)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || value === `\${${key}}`) {
      continue;
    }
    result[key] = value;
  }
  return result;
}

function sameFileEnv(left: ServerEntry["env"], right: unknown): boolean {
  const a = fileEnv(left);
  const b = fileEnv(right);
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

// pi.mcp/file-config.ts runs a file program in the location's folder unless its entry names one.
function sameFileTarget(
  definition: ServerEntry,
  raw: Record<string, unknown>,
  baseCwd: string | undefined,
): boolean {
  if (typeof raw.url === "string") {
    return typeof definition.url === "string" && urlOf(definition) === URL.parse(raw.url)?.href;
  }
  if (typeof raw.command !== "string" || definition.command !== raw.command) {
    return false;
  }
  const args: unknown[] = Array.isArray(raw.args) ? raw.args : [];
  const configuredArgs = definition.args ?? [];
  if (
    args.length !== configuredArgs.length ||
    !args.every((arg, i) => arg === configuredArgs[i]) ||
    localDirectory(definition.cwd, baseCwd) !==
      localDirectory(typeof raw.cwd === "string" ? raw.cwd : undefined, baseCwd)
  ) {
    return false;
  }
  return sameFileEnv(definition.env, raw.env);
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

function projectFolderFor(path: string): string {
  const normalized = normalizedPath(path);
  const folder = normalized.slice(0, -"/.pi/mcp.json".length);
  return folder === "" ? "/" : folder;
}

function sameProjectFile(path: string, cwd: string | undefined): boolean {
  return (
    cwd !== undefined && normalizedPath(path) === posix.join(normalizedPath(cwd), ".pi", "mcp.json")
  );
}

function fileEnabled(path: string, ownership: Ownership, projectFile: boolean): boolean {
  const normalized = normalizedPath(path);
  return (
    (normalized.endsWith("/.config/pi/mcp.json") && ownership.machineFile) ||
    (projectFile && ownership.projectFile)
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
  const isExplicit = (entry: NativeFileEntry | undefined): boolean =>
    (field === "requestTimeoutMs"
      ? entry?.explicitRequestTimeoutMs
      : entry?.explicitProtocolVersion) === true;
  const entry =
    isExplicit(sourceEntry) || sourceEntry?.derived[field] !== undefined
      ? sourceEntry
      : machineEntry;
  return (
    !isExplicit(entry) &&
    entry?.derived[field] !== undefined &&
    configValue === entry.derived[field]
  );
}

function removeNativeDerivedSettings(
  config: ServerEntry,
  sourceEntry: NativeFileEntry | undefined,
  machineEntry: NativeFileEntry | undefined,
): void {
  // Roam's file client applies native timeout and protocol itself. Explicit adapter
  // fields and higher-precedence overrides remain adapter-specific.
  for (const field of ["requestTimeoutMs", "protocolVersion"] as const) {
    if (sourceDerivedSettingMatches(config[field], sourceEntry, machineEntry, field)) {
      delete config[field];
    }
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
  readonly raw: Record<string, unknown>;
  readonly derived: ReturnType<typeof nativeTimeoutProtocol>;
  readonly explicitRequestTimeoutMs: boolean;
  readonly explicitProtocolVersion: boolean;
}

interface NativeKeyServer {
  readonly name: string;
  readonly entry: NativeFileEntry;
  readonly runs: boolean;
  readonly source: "machine" | "project";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Pi reads the original machine file. Merged provenance alone loses any name overridden
// by a project or adapter-specific layer. Keep names, raw entries and native-derived settings.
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
        raw: definition,
        derived: nativeTimeoutProtocol(definition),
        explicitRequestTimeoutMs: Object.hasOwn(definition, "requestTimeoutMs"),
        explicitProtocolVersion: Object.hasOwn(definition, "protocolVersion"),
      });
    }
  }
  return { accepted: true, names, entries };
}

// pi.mcp/file-config.ts's project override: only "enabled" may change the machine server.
function nativeOverrideEnabled(entry: NativeFileEntry | undefined): boolean | undefined {
  if (entry === undefined) {
    return undefined;
  }
  const { raw } = entry;
  if (
    raw.command !== undefined ||
    raw.url !== undefined ||
    raw.type !== undefined ||
    !Object.keys(raw).every((key) => key === "enabled")
  ) {
    return undefined;
  }
  return typeof raw.enabled === "boolean" ? raw.enabled : undefined;
}

function observedNativeFile(text: string | undefined, unreadable?: boolean): NativeFile {
  if (unreadable === true || text === undefined) {
    return { accepted: unreadable !== true, names: new Map(), entries: new Map() };
  }
  return nativeFile(text);
}

function readLocalNativeFile(path: string): NativeFile {
  try {
    return nativeFile(readFileSync(path, "utf8"));
  } catch (error: unknown) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return { accepted: missing, names: new Map(), entries: new Map() };
  }
}

function protectedSource(path: string): boolean {
  return (
    path === "roam-settings" ||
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

function projectFileKey(machineId: string | undefined, path: string): string {
  return `${machineId ?? ""}\0${path}`;
}

interface LoadScope {
  readonly machineId: string | undefined;
  readonly cwd: string | undefined;
}

interface DefinitionsSnapshot {
  readonly scope: LoadScope;
  readonly managed: Set<string>;
  readonly fileNames: Map<
    string,
    { readonly name: string; readonly source: "machine" | "project" }
  >;
  aliases: Map<string, string> | undefined;
  aliasesVersion: number;
}

interface VersionedNativeFile {
  readonly file: NativeFile;
  readonly version: number;
}

function newestNativeFile(
  listed: VersionedNativeFile | undefined,
  observed: VersionedNativeFile | undefined,
): NativeFile | undefined {
  return listed !== undefined && (observed === undefined || listed.version >= observed.version)
    ? listed.file
    : observed?.file;
}

function pruneUnlisted(
  previousKeys: readonly string[],
  listed: ReadonlyMap<string, VersionedNativeFile>,
  observed: Map<string, VersionedNativeFile>,
): void {
  for (const key of previousKeys) {
    if (!listed.has(key)) {
      observed.delete(key);
    }
  }
}

export class Coexistence {
  #ownership: Ownership = inactive;
  cwd: string | undefined;
  isLocalMachine = false;
  readonly #specific: (entry: ServerEntry) => boolean;
  #machineId: string | undefined;
  #fileVersion = 0;
  #observedMachineFiles = new Map<string, VersionedNativeFile>();
  #observedProjectFiles = new Map<string, VersionedNativeFile>();
  #listedMachineFiles = new Map<string, VersionedNativeFile>();
  #listedProjectFiles = new Map<string, VersionedNativeFile>();
  #localMachine: NativeFile | undefined;
  #localProjectFiles = new Map<string, NativeFile>();
  #nativeFiles: readonly NativeFileText[] = [];
  #snapshots = new WeakMap<Readonly<Record<string, ServerEntry>>, DefinitionsSnapshot>();
  #definitionSnapshots = new WeakMap<ServerEntry, DefinitionsSnapshot>();
  #baseSnapshot: DefinitionsSnapshot | undefined;
  #latestSnapshot: DefinitionsSnapshot | undefined;
  #aliasesVersion = 0;

  constructor(specific: (entry: ServerEntry) => boolean) {
    this.#specific = specific;
  }

  get ownership(): Ownership {
    return this.#ownership;
  }

  set ownership(value: Ownership) {
    this.#ownership = value;
    this.#aliasesVersion += 1;
  }

  #resetDerived(): void {
    this.#localMachine = undefined;
    this.#localProjectFiles = new Map();
    this.#snapshots = new WeakMap();
    this.#definitionSnapshots = new WeakMap();
    this.#baseSnapshot = undefined;
    this.#latestSnapshot = undefined;
    this.#aliasesVersion += 1;
  }

  captureRollback(): () => void {
    const saved = {
      ownership: this.#ownership,
      cwd: this.cwd,
      isLocalMachine: this.isLocalMachine,
      machineId: this.#machineId,
      observedMachine: new Map(this.#observedMachineFiles),
      observedProject: new Map(this.#observedProjectFiles),
      listedMachine: new Map(this.#listedMachineFiles),
      listedProject: new Map(this.#listedProjectFiles),
      nativeFiles: this.#nativeFiles,
    };
    return () => {
      ({ cwd: this.cwd, isLocalMachine: this.isLocalMachine } = saved);
      this.#ownership = saved.ownership;
      this.#machineId = saved.machineId;
      this.#observedMachineFiles = new Map(saved.observedMachine);
      this.#observedProjectFiles = new Map(saved.observedProject);
      this.#listedMachineFiles = new Map(saved.listedMachine);
      this.#listedProjectFiles = new Map(saved.listedProject);
      this.#nativeFiles = saved.nativeFiles;
      this.#resetDerived();
    };
  }

  setMachineId(machineId: string | undefined): void {
    if (machineId !== this.#machineId) {
      this.#machineId = machineId;
      this.#observedMachineFiles.clear();
      this.#observedProjectFiles.clear();
      this.#listedMachineFiles.clear();
      this.#listedProjectFiles.clear();
      this.#nativeFiles = [];
      this.#resetDerived();
    }
  }

  observeMachineFile(machineId: string, path: string, text: string | undefined): void {
    const normalized = normalizedPath(path);
    const entry: VersionedNativeFile = {
      file: observedNativeFile(text),
      version: ++this.#fileVersion,
    };
    if (normalized.endsWith("/.config/pi/mcp.json")) {
      this.#observedMachineFiles.set(machineId, entry);
      this.#aliasesVersion += 1;
    } else if (normalized.endsWith("/.pi/mcp.json")) {
      this.#observedProjectFiles.set(projectFileKey(machineId, normalized), entry);
      this.#aliasesVersion += 1;
    }
  }

  setNativeFiles(files: readonly NativeFileText[]): void {
    const previousListedMachines = [...this.#listedMachineFiles.keys()];
    const previousListedProjects = [...this.#listedProjectFiles.keys()];
    this.#nativeFiles = files;
    this.#localProjectFiles.clear();
    this.#listedMachineFiles.clear();
    this.#listedProjectFiles.clear();
    this.#aliasesVersion += 1;
    for (const file of files) {
      const entry: VersionedNativeFile = {
        file: observedNativeFile(file.text, file.unreadable),
        version: ++this.#fileVersion,
      };
      if (file.source === "machine") {
        if (file.machine !== undefined) {
          this.#listedMachineFiles.set(file.machine, entry);
        }
      } else if (file.folder !== undefined) {
        this.#listedProjectFiles.set(
          projectFileKey(file.machine, posix.join(normalizedPath(file.folder), ".pi", "mcp.json")),
          entry,
        );
      }
    }
    pruneUnlisted(previousListedMachines, this.#listedMachineFiles, this.#observedMachineFiles);
    pruneUnlisted(previousListedProjects, this.#listedProjectFiles, this.#observedProjectFiles);
  }

  #loadScope(scope?: DurableConfigScope): LoadScope {
    return {
      machineId: scope?.envId ?? this.#machineId,
      cwd: scope?.cwd ?? this.cwd,
    };
  }

  #createDefinitionsSnapshot(scope?: DurableConfigScope): DefinitionsSnapshot {
    const loadScope = this.#loadScope(scope);
    this.#localMachine = undefined;
    this.#localProjectFiles.clear();
    return {
      scope: loadScope,
      managed: new Set(),
      fileNames: new Map(),
      aliases: undefined,
      aliasesVersion: this.#aliasesVersion,
    };
  }

  readonly shouldManageServer = (
    name: string,
    definition: ServerEntry,
    source: string | undefined,
    definitions: Readonly<Record<string, ServerEntry>> = { [name]: definition },
    scope?: DurableConfigScope,
  ): boolean => {
    let definitionsSnapshot = this.#snapshots.get(definitions);
    if (definitionsSnapshot === undefined) {
      definitionsSnapshot = this.#createDefinitionsSnapshot(scope);
      this.#snapshots.set(definitions, definitionsSnapshot);
    }
    this.#definitionSnapshots.set(definition, definitionsSnapshot);
    this.#latestSnapshot = definitionsSnapshot;
    if (
      definitionsSnapshot.scope.machineId === this.#machineId &&
      definitionsSnapshot.scope.cwd === this.cwd
    ) {
      this.#baseSnapshot = definitionsSnapshot;
    }
    const manage = this.#manage(name, definition, source, definitionsSnapshot);
    if (manage) {
      definitionsSnapshot.managed.add(name);
    } else {
      definitionsSnapshot.managed.delete(name);
    }
    definitionsSnapshot.aliases = undefined;
    return manage;
  };

  #manage(
    name: string,
    definition: ServerEntry,
    source: string | undefined,
    snapshotState: DefinitionsSnapshot,
  ): boolean {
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
    if (fileEnabled(path, ownership, this.#isNativeProjectFile(path, snapshotState.scope))) {
      return this.#manageNativeFile(name, definition, config, path, snapshotState);
    }
    if (this.#specific(config)) {
      return true;
    }
    return !this.#overlapsHeldServer(name, definition);
  }

  #isNativeProjectFile(path: string, loadScope: LoadScope): boolean {
    if (sameProjectFile(path, loadScope.cwd)) {
      return true;
    }
    const machine = loadScope.machineId;
    return (
      machine !== undefined &&
      this.#nativeFiles.some(
        (file) =>
          file.source === "project" &&
          file.machine === machine &&
          file.folder !== undefined &&
          sameProjectFile(path, file.folder),
      )
    );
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
    snapshotState: DefinitionsSnapshot,
  ): boolean {
    const { machineId, cwd } = snapshotState.scope;
    const native = this.#nativeFile(path, snapshotState.scope);
    if (native === undefined || !native.accepted) {
      return true;
    }
    const isProject = this.#isNativeProjectFile(path, snapshotState.scope);
    const project = isProject ? native : this.#currentProjectFile(snapshotState.scope);
    const folder = isProject ? projectFolderFor(path) : cwd;
    const key = fileKey(name);
    const server = this.#nativeKeyServer(key, project, snapshotState.scope);
    if (this.#nativeSupplies(name, definition, server, folder)) {
      const first = snapshotState.fileNames.get(key)?.name;
      if ((first !== undefined && first !== name) || !acceptsFileEntry(name, definition)) {
        return true;
      }
      // pi.mcp ignores unknown adapter options, so reserve its name even if we also run it.
      snapshotState.fileNames.set(key, {
        name,
        source: isProject ? "project" : "machine",
      });
      if (typeof definition.command === "string") {
        delete config.env;
      }
      const machineEntry = this.#machineEntry(isProject, machineId, name);
      removeNativeDerivedSettings(config, server?.entry, machineEntry);
      return this.#specific(config);
    }
    // A project transport is refused when the machine file defines the same name, and policy
    // fields are ignored by file-config. Reserve any native server's namespace before retaining.
    if (server !== undefined && !snapshotState.fileNames.has(key)) {
      snapshotState.fileNames.set(key, { name: server.name, source: server.source });
    }
    return true;
  }

  #machineEntry(
    isProject: boolean,
    machineId: string | undefined,
    name: string,
  ): NativeFileEntry | undefined {
    if (!isProject || !this.ownership.machineFile) {
      return undefined;
    }
    return this.#machineNativeFile(machineId)?.entries.get(name);
  }

  #nativeSupplies(
    name: string,
    definition: ServerEntry,
    server: NativeKeyServer | undefined,
    baseCwd: string | undefined,
  ): boolean {
    return (
      server?.runs === true &&
      server.name === name &&
      sameFileTarget(definition, server.entry.raw, baseCwd)
    );
  }

  #nativeKeyServer(
    key: string,
    project: NativeFile | undefined,
    loadScope: LoadScope,
  ): NativeKeyServer | undefined {
    const machine = this.ownership.machineFile
      ? this.#machineNativeFile(loadScope.machineId)
      : undefined;
    const machineName = machine?.names.get(key);
    if (machineName !== undefined) {
      const entry = machine?.entries.get(machineName);
      if (entry === undefined) {
        return undefined;
      }
      const toggle =
        project?.accepted === true
          ? nativeOverrideEnabled(project.entries.get(machineName))
          : undefined;
      return {
        name: machineName,
        entry,
        runs: toggle ?? entry.raw.enabled !== false,
        source: "machine",
      };
    }
    if (project === undefined || !project.accepted) {
      return undefined;
    }
    const projectName = project.names.get(key);
    if (projectName === undefined) {
      return undefined;
    }
    const entry = project.entries.get(projectName);
    return entry === undefined
      ? undefined
      : { name: projectName, entry, runs: entry.raw.enabled !== false, source: "project" };
  }

  #currentProjectFile(loadScope: LoadScope): NativeFile | undefined {
    if (!this.ownership.projectFile || loadScope.cwd === undefined) {
      return undefined;
    }
    return this.#nativeFile(
      posix.join(normalizedPath(loadScope.cwd), ".pi", "mcp.json"),
      loadScope,
    );
  }

  #machineNativeFile(machineId: string | undefined): NativeFile | undefined {
    const latest =
      machineId === undefined
        ? undefined
        : newestNativeFile(
            this.#listedMachineFiles.get(machineId),
            this.#observedMachineFiles.get(machineId),
          );
    if (latest !== undefined) {
      return latest;
    }
    if (machineId !== this.#machineId || !this.isLocalMachine) {
      return undefined;
    }
    this.#localMachine ??= readLocalNativeFile(join(homedir(), ".config", "pi", "mcp.json"));
    return this.#localMachine;
  }

  #nativeFile(path: string, loadScope: LoadScope): NativeFile | undefined {
    const normalized = normalizedPath(path);
    if (normalized.endsWith("/.config/pi/mcp.json")) {
      return this.#machineNativeFile(loadScope.machineId);
    }
    if (!normalized.endsWith("/.pi/mcp.json")) {
      return undefined;
    }
    const { machineId } = loadScope;
    const listed =
      this.#listedProjectFiles.get(projectFileKey(machineId, normalized)) ??
      (machineId === undefined
        ? undefined
        : this.#listedProjectFiles.get(projectFileKey(undefined, normalized)));
    const latest = newestNativeFile(
      listed,
      this.#observedProjectFiles.get(projectFileKey(machineId, normalized)),
    );
    if (latest !== undefined) {
      return latest;
    }
    if (!this.isLocalMachine || machineId !== this.#machineId) {
      return undefined;
    }
    const file = this.#localProjectFiles.get(normalized) ?? readLocalNativeFile(normalized);
    this.#localProjectFiles.set(normalized, file);
    return file;
  }

  #locationFileNames(): string[] {
    const names: string[] = [];
    for (const file of this.#nativeFiles) {
      if (file.source === "machine" ? !this.ownership.machineFile : !this.ownership.projectFile) {
        continue;
      }
      if (file.unreadable === true || file.text === undefined) {
        continue;
      }
      names.push(...nativeFile(file.text).names.values());
    }
    return names;
  }

  #computeAliases(snapshotState: DefinitionsSnapshot): Map<string, string> {
    const aliases = new Map<string, string>();
    const fileNames: string[] = [];
    if (this.ownership.active && this.ownership.machineFile) {
      const machine = this.#machineNativeFile(snapshotState.scope.machineId);
      if (machine !== undefined) {
        fileNames.push(...machine.names.values());
      }
    }
    if (this.ownership.active && this.ownership.projectFile) {
      for (const { name, source } of snapshotState.fileNames.values()) {
        if (source === "project") {
          fileNames.push(name);
        }
      }
    }
    fileNames.push(...this.#locationFileNames());
    const reserved = nativeNames(this.ownership.servers, fileNames);
    const segment = (key: string): string => key.replace(/[^A-Za-z0-9_]/g, "_");
    const names = [...snapshotState.managed].sort();
    const taken = new Set([...reserved, ...names.map(segment)]);
    for (const key of names) {
      if (reserved.has(segment(key)) || reserved.has(part(key))) {
        let candidate = `${part(key)}_adapter`;
        for (let i = 2; taken.has(segment(candidate)); i++) {
          candidate = `adapter${i}_${part(key)}`;
        }
        taken.add(segment(candidate));
        aliases.set(key, candidate);
      }
    }
    return aliases;
  }

  readonly resolveServerNamespace = (
    name: string,
    definition?: ServerEntry,
  ): string | undefined => {
    if (!this.ownership.active) {
      return undefined;
    }
    let snapshotState: DefinitionsSnapshot | undefined;
    if (definition !== undefined) {
      snapshotState = this.#definitionSnapshots.get(definition);
    } else {
      snapshotState = this.#baseSnapshot;
      if (snapshotState === undefined || !snapshotState.managed.has(name)) {
        snapshotState = this.#latestSnapshot ?? snapshotState;
      }
    }
    if (snapshotState === undefined) {
      return undefined;
    }
    if (
      snapshotState.aliases === undefined ||
      snapshotState.aliasesVersion !== this.#aliasesVersion
    ) {
      snapshotState.aliases = this.#computeAliases(snapshotState);
      snapshotState.aliasesVersion = this.#aliasesVersion;
    }
    return snapshotState.aliases.get(name);
  };
}
