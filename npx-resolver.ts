// npx-resolver.ts - Resolve npx/npm exec binaries to avoid npm parent processes
import type { ChildProcess } from "node:child_process";
import {
  existsSync,
  readFileSync,
  realpathSync,
  readdirSync,
  statSync,
  openSync,
  readSync,
  closeSync,
} from "node:fs";
import { dirname, join, extname, resolve, sep } from "node:path";
import { asObjectRecord } from "./mcp-output-values.ts";
import {
  classifyNpxCommand,
  parseInvocation,
  parsePackageSpec,
  type ParsedInvocation,
  type ParsedPackageSpec,
} from "./npx-invocation.ts";
import { loadCacheEntry, saveCacheEntry, type NpxCacheEntry } from "./npx-resolution-cache.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import { spawn } from "cross-spawn";
import { platform } from "node:os";
import { logger } from "./logger.ts";
import { terminateChildProcess } from "./utils.ts";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
// Match the prior synchronous 10s npm config cap so slow/broken npm setups fall back without stalling startup.
const NPM_CONFIG_TIMEOUT_MS = 10_000;
interface PackageManifest {
  bin: string | Record<string, string>;
  version?: string;
}

export interface NpxResolution {
  binPath: string;
  extraArgs: string[];
  nodeArgs: string[] | null;
}

export async function resolveNpxBinary(
  command: string,
  args: string[],
  signal?: AbortSignal,
): Promise<NpxResolution | null> {
  throwIfAborted(signal);
  const parsed = parseInvocation(command, args);

  if (!parsed) {
    return null;
  }

  const packageSpec = parsePackageSpec(parsed.packageSpec);
  if (!packageSpec) {
    return null;
  }
  const cacheKey = JSON.stringify([command, ...args]);
  const cached = resolveCachedBinary(cacheKey, packageSpec, parsed);
  if (cached !== null) {
    return cached;
  }

  const npmCommand = resolveNpmExecutable(command);
  let lookup = await resolveFromNpmCache(parsed.packageSpec, npmCommand, parsed.binName, signal);
  if (lookup.status === "bin-mismatch") {
    return null;
  }
  if (lookup.status === "miss") {
    // Slow path: force npx cache population.
    await forceNpxCache(parsed.packageSpec, npmCommand, signal);
    lookup = await resolveFromNpmCache(parsed.packageSpec, npmCommand, parsed.binName, signal);
  }
  if (lookup.status !== "resolved") {
    return null;
  }
  const resolved = lookup.entry;
  saveResolvedBinary(cacheKey, resolved);
  return {
    binPath: resolved.resolvedBin,
    extraArgs: parsed.extraArgs,
    nodeArgs: resolved.nodeArgs,
  };
}

function resolveCachedBinary(
  cacheKey: string,
  { packageName, exactVersion }: ParsedPackageSpec,
  { binName, extraArgs }: ParsedInvocation,
): NpxResolution | null {
  const cached = loadCacheEntry(cacheKey);
  if (
    !cached ||
    Date.now() - cached.resolvedAt >= CACHE_TTL_MS ||
    (exactVersion !== undefined && cached.packageVersion !== exactVersion) ||
    !existsSync(cached.resolvedBin)
  ) {
    return null;
  }
  if (binName !== undefined || platform() === "win32") {
    const current = recheckCachedBin(cached, packageName, binName);
    return current === null ? null : { ...current, extraArgs };
  }
  return { binPath: cached.resolvedBin, extraArgs, nodeArgs: readNodeArgs(cached.resolvedBin) };
}

type PackageBinLookup =
  | {
      status: "resolved";
      entry: Pick<NpxCacheEntry, "resolvedBin" | "nodeArgs" | "packageVersion">;
    }
  | { status: "bin-mismatch" }
  | { status: "miss" };

type NpmCacheLookup =
  | { status: "resolved"; entry: NpxCacheEntry }
  | { status: "bin-mismatch" }
  | { status: "miss" };

function recheckCachedBin(
  cached: NpxCacheEntry,
  packageName: string,
  binName?: string,
): Pick<NpxResolution, "binPath" | "nodeArgs"> | null {
  // A shim or native binary can survive replacement of the manifest's selected entry.
  if (cached.packageDir === undefined) {
    return null;
  }
  const current = resolvePackageBin(cached.packageDir, packageName, binName);
  return current.status === "resolved" &&
    current.entry.resolvedBin === cached.resolvedBin &&
    current.entry.packageVersion === cached.packageVersion
    ? { binPath: current.entry.resolvedBin, nodeArgs: current.entry.nodeArgs }
    : null;
}

function resolveNpmExecutable(command: string): string {
  if (!command.includes("/") && !command.includes("\\")) {
    return "npm";
  }
  if (classifyNpxCommand(command) === "npm" && existsSync(command)) {
    return command;
  }
  const sibling = join(dirname(command), "npm");
  return existsSync(sibling) ? sibling : "npm";
}

function saveResolvedBinary(cacheKey: string, resolved: NpxCacheEntry): void {
  if (saveCacheEntry(cacheKey, resolved) === "busy") {
    logger.warn(
      "MCP: npx cache not saved because another process holds its lock; using the resolved binary",
    );
  }
}

async function resolveFromNpmCache(
  packageSpec: string,
  npmCommand: string,
  binName?: string,
  signal?: AbortSignal,
): Promise<NpmCacheLookup> {
  const cacheDir = await getNpmCacheDir(npmCommand, signal);
  if (cacheDir === null) {
    return { status: "miss" };
  }

  const parsedSpec = parsePackageSpec(packageSpec);
  if (!parsedSpec) {
    return { status: "miss" };
  }

  const { packageName, exactVersion } = parsedSpec;
  const packageDir = findCachedPackageDir(cacheDir, packageName, exactVersion);
  if (packageDir === null) {
    return { status: "miss" };
  }
  const executable = resolvePackageBin(packageDir, packageName, binName);
  if (executable.status !== "resolved") {
    return executable;
  }
  return {
    status: "resolved",
    entry: { ...executable.entry, packageDir, resolvedAt: Date.now() },
  };
}

function resolvePackageBin(
  packageDir: string,
  packageName: string,
  binName?: string,
): PackageBinLookup {
  const pkg = readPackage(packageDir);
  if (!pkg) {
    return { status: "miss" };
  }
  const bin = chooseBin(pkg.bin, packageName, binName);
  if (!bin || bin.relativePath === "") {
    return binName !== undefined ? { status: "bin-mismatch" } : { status: "miss" };
  }
  const executable = resolveBin(packageDir, bin);
  if (executable === null) {
    return { status: "miss" };
  }
  return {
    status: "resolved",
    entry: {
      ...executable,
      ...(pkg.version !== undefined ? { packageVersion: pkg.version } : {}),
    },
  };
}

const FORCE_CACHE_TIMEOUT_MS = 30_000;

function readPackage(packageDir: string): PackageManifest | null {
  const path = join(packageDir, "package.json");
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
    const pkg = asObjectRecord(raw);
    if (!pkg || (pkg.version !== undefined && typeof pkg.version !== "string")) {
      return null;
    }
    const bin = readBinField(pkg.bin);
    return bin === null
      ? null
      : { bin, ...(pkg.version !== undefined ? { version: pkg.version } : {}) };
  } catch {
    return null;
  }
}

function readBinField(value: unknown): string | Record<string, string> | null {
  if (typeof value === "string") {
    return value;
  }
  const record = asObjectRecord(value);
  if (!record || Array.isArray(value)) {
    return null;
  }
  const bin: Array<[string, string]> = [];
  for (const [name, path] of Object.entries(record)) {
    if (typeof path !== "string") {
      return null;
    }
    bin.push([name, path]);
  }
  return Object.fromEntries(bin);
}

interface BinChoice {
  name: string;
  relativePath: string;
}
function chooseBin(
  bin: string | Record<string, string>,
  packageName: string,
  explicitBin?: string,
): BinChoice | null {
  const entries = typeof bin === "string" ? { [defaultBinName(packageName)]: bin } : bin;
  const candidates = explicitBin === undefined ? buildBinCandidates(packageName) : [explicitBin];
  for (const candidate of candidates) {
    const path = Object.hasOwn(entries, candidate) ? entries[candidate] : undefined;
    if (path !== undefined && path !== "") {
      return { name: candidate, relativePath: path };
    }
  }
  if (explicitBin !== undefined) {
    return null;
  }
  const first = Object.entries(entries)[0];
  return first ? { name: first[0], relativePath: first[1] } : null;
}

function resolveBin(
  packageDir: string,
  bin: BinChoice,
): Pick<NpxCacheEntry, "resolvedBin" | "nodeArgs"> | null {
  const path = resolve(packageDir, bin.relativePath);
  if (platform() === "win32") {
    return resolveWindowsBin(packageDir, bin.name, path);
  }
  const resolvedBin = findBinShim(packageDir, bin.name, false) ?? (existsSync(path) ? path : null);
  return resolvedBin === null ? null : { resolvedBin, nodeArgs: readNodeArgs(resolvedBin) };
}

function resolveWindowsBin(
  packageDir: string,
  name: string,
  path: string,
): Pick<NpxCacheEntry, "resolvedBin" | "nodeArgs"> | null {
  const entryExists = existsSync(path);
  // Supervise native binaries and supported Node entries directly, without a cmd parent.
  if (entryExists) {
    if (extname(path).toLowerCase() === ".exe") {
      return { resolvedBin: path, nodeArgs: null };
    }
    const nodeArgs = readNodeArgs(path);
    if (nodeArgs !== null) {
      return { resolvedBin: path, nodeArgs };
    }
  }
  const resolvedBin =
    findBinShim(packageDir, name, true) ??
    (entryExists && /\.(?:com|cmd|bat)$/i.test(path) ? path : null);
  return resolvedBin === null ? null : { resolvedBin, nodeArgs: null };
}

function findBinShim(packageDir: string, name: string, windows: boolean): string | null {
  if (name === "") {
    return null;
  }
  const base = join(findNodeModulesDir(packageDir), ".bin", name);
  for (const candidate of windows ? [`${base}.exe`, `${base}.cmd`] : [base]) {
    const linked = existsSync(candidate) ? safeRealpath(candidate) : "";
    if (linked !== "") {
      return linked;
    }
  }
  return null;
}

async function forceNpxCache(
  packageSpec: string,
  npmCommand: string,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  try {
    await new Promise<void>((complete, reject) => {
      const proc = spawn(
        npmCommand,
        ["exec", "--yes", "--package", packageSpec, "--", "node", "-e", "1"],
        { stdio: "ignore", windowsHide: true },
      );
      const timer = setTimeout(() => {
        terminateChildProcess(proc);
        reject(new Error("timeout"));
      }, FORCE_CACHE_TIMEOUT_MS);
      const abort = () => {
        terminateChildProcess(proc);
        reject(signal?.reason instanceof Error ? signal.reason : new Error("MCP request aborted"));
      };
      signal?.addEventListener("abort", abort, { once: true });
      timer.unref();
      proc.on("close", () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        complete();
      });
      proc.on("error", (err) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        reject(err);
      });
    });
  } catch {
    if (signal?.aborted === true) {
      throwIfAborted(signal);
    }
    // Ignore failures, resolution will fall back to original command
  }
  throwIfAborted(signal);
}

function buildBinCandidates(packageName: string): string[] {
  const candidates: string[] = [];

  if (packageName.startsWith("@")) {
    const namePart = packageName.split("/")[1] ?? "";
    const scopePart = packageName.split("/")[0]?.replace("@", "") ?? "";
    if (namePart !== "") {
      candidates.push(namePart);
    }
    if (scopePart !== "" && namePart !== "") {
      candidates.push(`${scopePart}-${namePart}`);
    }
  } else {
    candidates.push(packageName);
  }

  return [...new Set(candidates.filter(Boolean))];
}

function defaultBinName(packageName: string): string {
  if (packageName.startsWith("@")) {
    const parts = packageName.split("/");
    return parts[1] ?? packageName.replace("@", "").replace("/", "-");
  }
  return packageName;
}

function findCachedPackageDir(
  cacheDir: string,
  packageName: string,
  exactVersion?: string,
): string | null {
  const npxDir = join(cacheDir, "_npx");
  if (!existsSync(npxDir)) {
    return null;
  }

  const packagePathParts = packageName.startsWith("@") ? packageName.split("/") : [packageName];

  const candidates = readdirSync(npxDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const full = join(npxDir, entry.name);
      const mtime = safeStatMtime(full);
      return { name: entry.name, mtime };
    })
    .sort((a, b) => b.mtime - a.mtime);

  for (const entry of candidates) {
    const pkgDir = join(npxDir, entry.name, "node_modules", ...packagePathParts);
    const packageJsonPath = join(pkgDir, "package.json");
    if (!existsSync(packageJsonPath)) {
      continue;
    }
    if (
      exactVersion !== undefined &&
      exactVersion !== "" &&
      !matchesPackageVersion(packageJsonPath, exactVersion)
    ) {
      continue;
    }
    return pkgDir;
  }

  return null;
}

function matchesPackageVersion(path: string, exactVersion: string): boolean {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return asObjectRecord(raw)?.version === exactVersion;
  } catch {
    return false;
  }
}

function findNodeModulesDir(packageDir: string): string {
  const parts = packageDir.split(sep);
  const idx = parts.lastIndexOf("node_modules");
  if (idx >= 0) {
    return parts.slice(0, idx + 1).join(sep);
  }
  return join(packageDir, "..");
}

function readNodeArgs(binPath: string): string[] | null {
  try {
    const fd = openSync(binPath, "r");
    try {
      const buf = Buffer.alloc(256);
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      const text = buf.toString("utf-8", 0, bytesRead);
      if (!text.startsWith("#!")) {
        return [".js", ".mjs", ".cjs"].includes(extname(binPath).toLowerCase()) ? [] : null;
      }
      const lineEnd = text.indexOf("\n");
      if (lineEnd === -1 && bytesRead === buf.length) {
        return null;
      }
      return parseNodeShebang(text.slice(2, lineEnd === -1 ? undefined : lineEnd));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function parseNodeShebang(shebang: string): string[] | null {
  const [interpreter, ...words] = shebang.trim().split(/[ \t]+/);
  // Only translate plain tokens. Leave quoting and escapes to the package shim.
  if (!words.every((word) => /^[\w./:@+=,-]+$/.test(word))) {
    return null;
  }
  if (interpreter === "/usr/bin/env" || interpreter === "/bin/env") {
    if (words[0] === "-S") {
      words.shift();
    }
    return words.shift() === "node" ? words : null;
  }
  return /^\/(?:[\w.-]+\/)*node$/.test(interpreter ?? "") ? words : null;
}

const npmCacheDirCache = new Map<string, string | null>();
const npmCacheDirInFlight = new Map<string, Promise<string | null>>();

function readNpmCacheDir(npmCommand: string): Promise<string | null> {
  return new Promise<string | null>((complete) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      complete(value);
    };
    let proc: ChildProcess;
    try {
      proc = spawn(npmCommand, ["config", "get", "cache"], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      complete(null);
      return;
    }
    let stdout = "";
    const timer = setTimeout(() => {
      terminateChildProcess(proc);
      finish(null);
    }, NPM_CONFIG_TIMEOUT_MS);
    timer.unref();
    proc.stdout?.setEncoding("utf-8");
    proc.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    proc.on("close", (code) => {
      const path = code === 0 ? stdout.trim() : "";
      finish(path !== "" ? path : null);
    });
    proc.on("error", () => {
      finish(null);
    });
  });
}

async function getNpmCacheDir(npmCommand: string, signal?: AbortSignal): Promise<string | null> {
  throwIfAborted(signal);
  if (process.env.NPM_CONFIG_CACHE !== undefined && process.env.NPM_CONFIG_CACHE !== "") {
    return process.env.NPM_CONFIG_CACHE;
  }
  const cached = npmCacheDirCache.get(npmCommand);
  if (cached !== undefined) {
    return cached;
  }
  let inFlight = npmCacheDirInFlight.get(npmCommand);
  if (!inFlight) {
    inFlight = readNpmCacheDir(npmCommand)
      .then((value) => {
        // Do not permanently negative-cache transient npm config failures or timeouts.
        if (value !== null) {
          npmCacheDirCache.set(npmCommand, value);
        }
        return value;
      })
      .finally(() => {
        npmCacheDirInFlight.delete(npmCommand);
      });
    npmCacheDirInFlight.set(npmCommand, inFlight);
  }
  return abortable(inFlight, signal);
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return "";
  }
}

function safeStatMtime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}
