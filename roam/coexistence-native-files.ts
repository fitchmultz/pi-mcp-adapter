import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, resolve } from "node:path";
import { validateMcpServerConfig } from "@earendil-works/pi-roam/v1/worker";
import type { ServerEntry } from "../config-types.ts";
import { nativeTimeoutProtocol } from "./native-config.ts";

export interface HeldServer {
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

export interface NativeFile {
  readonly accepted: boolean;
  readonly names: Map<string, string>;
  readonly entries: ReadonlyMap<string, NativeFileEntry>;
}

export interface NativeFileEntry {
  readonly raw: Record<string, unknown>;
  readonly derived: ReturnType<typeof nativeTimeoutProtocol>;
  readonly explicitRequestTimeoutMs: boolean;
  readonly explicitProtocolVersion: boolean;
}

export interface NativeKeyServer {
  readonly name: string;
  readonly entry: NativeFileEntry;
  readonly runs: boolean;
  readonly source: "machine" | "project";
}

export interface VersionedNativeFile {
  readonly file: NativeFile;
  readonly version: number;
}

function expandHomePath(value: string): string {
  if (value === "~") {
    return homedir();
  }
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function urlOf({ url }: ServerEntry): string | undefined {
  return typeof url === "string" ? URL.parse(url)?.href : undefined;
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

export function sameTarget(
  definition: ServerEntry,
  transport: unknown,
  placement: { readonly isLocalMachine: boolean; readonly cwd: string | undefined },
): boolean {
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
export function sameFileTarget(
  definition: ServerEntry,
  raw: Record<string, unknown>,
  baseCwd: string | undefined,
): boolean {
  if (typeof raw["url"] === "string") {
    return typeof definition.url === "string" && urlOf(definition) === URL.parse(raw["url"])?.href;
  }
  if (typeof raw["command"] !== "string" || definition.command !== raw["command"]) {
    return false;
  }
  const args: unknown[] = Array.isArray(raw["args"]) ? raw["args"] : [];
  const configuredArgs = definition.args ?? [];
  if (
    args.length !== configuredArgs.length ||
    !args.every((arg, i) => arg === configuredArgs[i]) ||
    localDirectory(definition.cwd, baseCwd) !==
      localDirectory(typeof raw["cwd"] === "string" ? raw["cwd"] : undefined, baseCwd)
  ) {
    return false;
  }
  return sameFileEnv(definition.env, raw["env"]);
}

export function normalizedPath(path: string): string {
  return path.replaceAll("\\", "/");
}

export function projectFolderFor(path: string): string {
  const normalized = normalizedPath(path);
  const folder = normalized.slice(0, -"/.pi/mcp.json".length);
  return folder === "" ? "/" : folder;
}

export function sameProjectFile(path: string, cwd: string | undefined): boolean {
  return (
    cwd !== undefined && normalizedPath(path) === posix.join(normalizedPath(cwd), ".pi", "mcp.json")
  );
}

export function fileEnabled(path: string, ownership: Ownership, projectFile: boolean): boolean {
  const normalized = normalizedPath(path);
  return (
    (normalized.endsWith("/.config/pi/mcp.json") && ownership.machineFile) ||
    (projectFile && ownership.projectFile)
  );
}

// pi.mcp/file-config.ts applies these file-only rules after Pi's shared config validator.
export function acceptsFileEntry(name: string, definition: unknown): boolean {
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

export function removeNativeDerivedSettings(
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

export function fileKey(name: string): string {
  return name.replace(/[^A-Za-z0-9]+/g, "_");
}

// Pi reads the original machine file. Merged provenance alone loses any name overridden
// by a project or adapter-specific layer. Keep names, raw entries and native-derived settings.
export function nativeFile(text: string): NativeFile {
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
  const servers = file["mcpServers"];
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
export function nativeOverrideEnabled(entry: NativeFileEntry | undefined): boolean | undefined {
  if (entry === undefined) {
    return undefined;
  }
  const { raw } = entry;
  if (
    raw["command"] !== undefined ||
    raw["url"] !== undefined ||
    raw["type"] !== undefined ||
    !Object.keys(raw).every((key) => key === "enabled")
  ) {
    return undefined;
  }
  return typeof raw["enabled"] === "boolean" ? raw["enabled"] : undefined;
}

export function observedNativeFile(text: string | undefined, unreadable?: boolean): NativeFile {
  if (unreadable === true || text === undefined) {
    return { accepted: unreadable !== true, names: new Map(), entries: new Map() };
  }
  return nativeFile(text);
}

export function readLocalNativeFile(path: string): NativeFile {
  try {
    return nativeFile(readFileSync(path, "utf8"));
  } catch (error: unknown) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return { accepted: missing, names: new Map(), entries: new Map() };
  }
}

export function protectedSource(path: string): boolean {
  return (
    path === "roam-settings" ||
    path.endsWith("/fitch-mcp-adapter/mcp.json") ||
    path.endsWith("/.pi/agent/mcp.json") ||
    path.endsWith("/.mcp.json")
  );
}

export function part(name: string): string {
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
export function nativeNames(servers: readonly HeldServer[], files: Iterable<string>): Set<string> {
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

export function projectFileKey(machineId: string | undefined, path: string): string {
  return `${machineId ?? ""}\0${path}`;
}

export function newestNativeFile(
  listed: VersionedNativeFile | undefined,
  observed: VersionedNativeFile | undefined,
): NativeFile | undefined {
  return listed !== undefined && (observed === undefined || listed.version >= observed.version)
    ? listed.file
    : observed?.file;
}

export function pruneUnlisted(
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
