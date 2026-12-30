// Resolve npm executables directly only when the installed entry is unambiguous.
import { createHash } from "node:crypto";
import {
  constants,
  accessSync,
  lstatSync,
  readFileSync,
  realpathSync,
  readdirSync,
  statSync,
  openSync,
  readSync,
  closeSync,
} from "node:fs";
import type { ChildProcess } from "node:child_process";
import { dirname, join, extname, resolve, relative, isAbsolute, sep } from "node:path";
import { spawn } from "cross-spawn";
import normalizePackageBin from "npm-normalize-package-bin";
import { platform } from "node:os";
import { asObjectRecord } from "./mcp-output-values.ts";
import {
  classifyNpxCommand,
  parseInvocation,
  parsePackageSpec,
  type ParsedInvocation,
  type ParsedPackageSpec,
} from "./npx-invocation.ts";
import { isFreshNpxCacheEntry, loadCacheEntry, saveCacheEntry } from "./npx-resolution-cache.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import { logger } from "./logger.ts";
import { terminateChildProcess } from "./utils.ts";

const NPM_CONFIG_TIMEOUT_MS = 10_000;
const FORCE_CACHE_TIMEOUT_MS = 30_000;

interface NpmContext {
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

interface PackageBinary {
  packageDir: string;
  binPath: string;
  nodeArgs: string[] | null;
  binName: string;
}

export interface NpxResolution extends Pick<PackageBinary, "binPath" | "nodeArgs"> {
  extraArgs: string[];
  binDirectories: string[];
}

type Lookup<T> = { status: "resolved"; entry: T } | { status: "delegate" } | { status: "miss" };

type Request = ParsedInvocation & { spec: ParsedPackageSpec };

const npmBinaryInFlight = new Map<string, NpmLookup<PackageBinary>>();

function parseRequest(command: string, args: string[]): Request | null {
  const parsed = parseInvocation(command, args);
  const spec = parsed && parsePackageSpec(parsed.packageSpec);
  return !parsed || !spec || (parsed.binName !== undefined && !isBinName(parsed.binName))
    ? null
    : { ...parsed, spec };
}

export async function resolveNpxBinary(
  command: string,
  args: string[],
  signal?: AbortSignal,
  context: NpmContext = {},
): Promise<NpxResolution | null> {
  throwIfAborted(signal);
  const request = parseRequest(command, args);
  if (request === null) {
    return null;
  }
  const cwd = resolve(context.cwd ?? process.cwd());
  const env = context.env ?? process.env;
  const projectBins = ancestorBinDirectories(cwd);
  const local = findLocalBinary(projectBins, request);
  if (local.status !== "miss") {
    return localResolution(local, request, projectBins);
  }
  const npmCommand = resolveNpmExecutable(command);
  const cacheDir = await getNpmCacheDir(npmCommand, cwd, env, signal);
  throwIfAborted(signal);
  if (cacheDir === null) {
    return null;
  }
  // Read npm's configuration before using this key so project .npmrc changes take effect.
  const cacheKey = JSON.stringify([cwd, cacheDir, command, ...args]);
  // npm exec can use different registries and credentials even with the same cache directory.
  const inFlightKey = createHash("sha256")
    .update(JSON.stringify([cacheKey, npmCommand, env]))
    .digest("hex");
  const binary = await shareNpmLookup(npmBinaryInFlight, inFlightKey, signal, (sharedSignal) =>
    findNpmBinary(request, {
      cacheKey,
      npxDir: join(cacheDir, "_npx"),
      npmCommand,
      cwd,
      env,
      signal: sharedSignal,
    }),
  );
  throwIfAborted(signal);
  // Installation or npm config can race with a local package or shim being added.
  const currentLocal = findLocalBinary(projectBins, request);
  if (currentLocal.status !== "miss") {
    return localResolution(currentLocal, request, projectBins);
  }
  return binary === null || projectBins.some((dir) => hasBinShim(dir, binary.binName))
    ? null
    : resolution(binary, request, [
        join(packageModulesDirectory(binary.packageDir), ".bin"),
        ...projectBins,
      ]);
}

function localResolution(
  local: Lookup<PackageBinary>,
  request: Request,
  projectBins: string[],
): NpxResolution | null {
  return local.status === "resolved"
    ? resolution(local.entry, request, [
        ...projectBins,
        ...ancestorBinDirectories(local.entry.packageDir),
      ])
    : null;
}

function readPersistedBinary(
  cacheKey: string,
  npxDir: string,
  request: Request,
): PackageBinary | null {
  const cached = loadCacheEntry(cacheKey);
  if (
    cached === undefined ||
    !isFreshNpxCacheEntry(cached, Date.now()) ||
    cached.packageVersion !== request.spec.exactVersion
  ) {
    return null;
  }
  const installDir = relative(npxDir, cached.packageDir).split(sep)[0];
  if (
    installDir === undefined ||
    installDir === "" ||
    installDir === ".." ||
    cached.packageDir !== join(npxDir, installDir, "node_modules", request.spec.packageName)
  ) {
    return null;
  }
  const entry = installedBinary(cached.packageDir, npxDir, request);
  return entry?.binPath === cached.resolvedBin ? entry : null;
}

async function findNpmBinary(
  request: Request,
  options: {
    cacheKey: string;
    npxDir: string;
    npmCommand: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    signal: AbortSignal;
  },
): Promise<PackageBinary | null> {
  const { cacheKey, npxDir, npmCommand, cwd, env, signal } = options;
  const cached = readPersistedBinary(cacheKey, npxDir, request);
  if (cached !== null) {
    return cached;
  }
  const { spec } = request;
  let found = findCachedPackageDir(npxDir, spec);
  if (found.status === "miss") {
    await runNpm(
      npmCommand,
      ["exec", "--yes", "--package", request.packageSpec, "--", "node", "-e", "1"],
      {
        cwd,
        env,
        timeout: FORCE_CACHE_TIMEOUT_MS,
        capture: false,
        signal,
      },
    );
    if (signal.aborted) {
      return null;
    }
    found = findCachedPackageDir(npxDir, spec);
  }
  if (found.status !== "resolved") {
    return null;
  }
  const packageDir = found.entry;
  const binary = installedBinary(packageDir, npxDir, request);
  if (binary === null) {
    return null;
  }
  const saved = saveCacheEntry(cacheKey, {
    packageDir,
    resolvedBin: binary.binPath,
    resolvedAt: Date.now(),
    ...(spec.exactVersion !== undefined ? { packageVersion: spec.exactVersion } : {}),
  });
  if (saved === "busy") {
    logger.warn(
      "MCP: npx cache not saved because another process holds its lock; using the resolved binary",
    );
  }
  return binary;
}

function resolution(
  binary: PackageBinary,
  parsed: ParsedInvocation,
  binDirectories: string[],
): NpxResolution {
  return {
    binPath: binary.binPath,
    nodeArgs: binary.nodeArgs,
    extraArgs: parsed.extraArgs,
    binDirectories: [...new Set(binDirectories)],
  };
}

function ancestorBinDirectories(start: string): string[] {
  const dirs: string[] = [];
  for (let dir = start; ; dir = dirname(dir)) {
    // Do not generate node_modules/node_modules while walking a package path.
    if (!dir.endsWith(`${sep}node_modules`)) {
      dirs.push(join(dir, "node_modules", ".bin"));
    }
    if (dirname(dir) === dir) {
      return dirs;
    }
  }
}

function findLocalBinary(dirs: string[], request: Request): Lookup<PackageBinary> {
  const { spec } = request;
  const requestedBin = request.binName ?? spec.packageName;
  for (const [index, dir] of dirs.entries()) {
    const packageDir = join(dirname(dir), spec.packageName);
    const manifest = readPackage(packageDir);
    if (manifest.status === "delegate") {
      return manifest;
    }
    if (manifest.status === "resolved" && matchesVersion(manifest.entry, spec)) {
      const bin = chooseBin(manifest.entry, spec.packageName, request.binName);
      return resolveLocalBin(dirs.slice(0, index), { bin, packageDir, dir, requestedBin });
    }
    if (
      hasBinShim(dir, requestedBin) ||
      (request.binName === undefined && hasBinShim(dir, unscopedPackageName(spec.packageName)))
    ) {
      // Another package may own the name, or npm needs to check the version.
      return { status: "delegate" };
    }
  }
  return { status: "miss" };
}

function resolveLocalBin(
  nearerDirs: string[],
  {
    bin,
    packageDir,
    dir,
    requestedBin,
  }: {
    bin: BinChoice | null;
    packageDir: string;
    dir: string;
    requestedBin: string;
  },
): Lookup<PackageBinary> {
  if (
    bin === null ||
    nearerDirs.some((ancestor) => hasBinShim(ancestor, bin.name)) ||
    (requestedBin !== bin.name && hasBinShim(dir, requestedBin))
  ) {
    return { status: "delegate" };
  }
  const entry = resolveBin(packageDir, bin, dir);
  return entry === null ? { status: "delegate" } : { status: "resolved", entry };
}

function resolveNpmExecutable(command: string): string {
  if (!/[\\/]/.test(command)) {
    return "npm";
  }
  if (classifyNpxCommand(command) === "npm") {
    return command;
  }
  const sibling = join(dirname(command), command.replace(/^.*[\\/]/, "").replace(/^npx/i, "npm"));
  try {
    if (statSync(sibling).isFile()) {
      accessSync(sibling, platform() === "win32" ? constants.R_OK : constants.X_OK);
      return sibling;
    }
  } catch {
    // A missing or unusable sibling does not override npm on PATH.
  }
  return "npm";
}

function installedBinary(
  packageDir: string,
  npxDir: string,
  { spec, binName }: Request,
): PackageBinary | null {
  const cacheRoot = safeRealpath(npxDir);
  const pkgRoot = safeRealpath(packageDir);
  if (cacheRoot === null || pkgRoot === null || !isContained(cacheRoot, pkgRoot)) {
    return null;
  }
  const manifest = readPackage(packageDir);
  if (manifest.status !== "resolved" || !matchesVersion(manifest.entry, spec)) {
    return null;
  }
  const bin = chooseBin(manifest.entry, spec.packageName, binName);
  return bin === null ? null : resolveBin(packageDir, bin);
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function readPackage(packageDir: string): Lookup<Record<string, unknown>> {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
    const pkg = asObjectRecord(raw);
    return pkg && !Array.isArray(raw) ? { status: "resolved", entry: pkg } : { status: "delegate" };
  } catch (error) {
    return { status: isMissing(error) ? "miss" : "delegate" };
  }
}

function matchesVersion(pkg: Record<string, unknown>, spec: ParsedPackageSpec): boolean {
  return spec.exactVersion === undefined || pkg["version"] === spec.exactVersion;
}

type BinChoice = { name: string; relativePath: string };

function unscopedPackageName(name: string): string {
  return name.split("/").at(-1) ?? "";
}

function isBinName(name: string): boolean {
  return name !== "." && name !== ".." && /^[\w.@+-]+$/.test(name);
}

function chooseBin(
  pkg: Record<string, unknown>,
  packageName: string,
  explicitBin?: string,
): BinChoice | null {
  if (asObjectRecord(pkg["directories"])?.["bin"] !== undefined) {
    return null;
  }
  const bin = readBinMap(pkg);
  if (bin === undefined) {
    return null;
  }
  // Match libnpmexec: a single target wins, otherwise use the unscoped name.
  const name =
    explicitBin ?? defaultBinName(bin, typeof pkg["name"] === "string" ? pkg["name"] : packageName);
  return pickBin(bin, name);
}

function readBinMap(pkg: Record<string, unknown>): Record<string, string> | undefined {
  try {
    return normalizePackageBin({ ...pkg }).bin;
  } catch {
    // An invalid declaration (e.g., a non-string array entry) is not launchable.
    return undefined;
  }
}

function pickBin(bin: Record<string, string>, name: string | undefined): BinChoice | null {
  const relativePath =
    name !== undefined && isBinName(name) && Object.hasOwn(bin, name) ? bin[name] : undefined;
  return name === undefined || relativePath === undefined || relativePath === ""
    ? null
    : { name, relativePath };
}

function defaultBinName(bin: Record<string, string>, name: string): string | undefined {
  return new Set(Object.values(bin)).size === 1 ? Object.keys(bin)[0] : unscopedPackageName(name);
}

function shimPaths(dir: string, name: string): string[] {
  if (!isBinName(name)) {
    return [];
  }
  const path = join(dir, name);
  return platform() === "win32"
    ? [`${path}.exe`, `${path}.com`, `${path}.cmd`, `${path}.bat`, path]
    : [path];
}

function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    // Broken symlinks and entries we cannot inspect are unsafe to bypass.
    return !isMissing(error);
  }
}

function hasBinShim(dir: string, name: string): boolean {
  return shimPaths(dir, name).some(entryExists);
}

function resolveBin(
  packageDir: string,
  bin: BinChoice,
  localBinDir?: string,
): PackageBinary | null {
  const root = safeRealpath(packageDir);
  const path = resolve(packageDir, bin.relativePath);
  const target = safeRealpath(path);
  if (
    root === null ||
    target === null ||
    !isContained(packageDir, path) ||
    !isContained(root, target)
  ) {
    return null;
  }
  try {
    if (!statSync(target).isFile()) {
      return null;
    }
    return validateLaunch(packageDir, bin.name, target, localBinDir);
  } catch {
    return null;
  }
}

function matchesBinShims(
  packageDir: string,
  name: string,
  target: string,
  localBinDir: string | undefined,
): boolean {
  const modules = packageModulesDirectory(packageDir);
  const shims = shimPaths(localBinDir ?? join(modules, ".bin"), name).filter(entryExists);
  // A local manifest alone does not put its command on npm's PATH.
  // Follow symlinks, but never guess what a standalone shell/cmd wrapper executes.
  return (
    (localBinDir === undefined || shims.length > 0) &&
    shims.every((shim) => safeRealpath(shim) === target)
  );
}

function packageModulesDirectory(packageDir: string): string {
  const parent = dirname(packageDir);
  return (parent.split(sep).at(-1) ?? "").startsWith("@") ? dirname(parent) : parent;
}

function validateLaunch(
  packageDir: string,
  name: string,
  target: string,
  localBinDir: string | undefined,
): PackageBinary | null {
  if (!matchesBinShims(packageDir, name, target, localBinDir)) {
    return null;
  }
  const nodeArgs = readNodeArgs(target);
  const windows = platform() === "win32";
  if (windows && nodeArgs === null && !/\.(?:exe|com)$/i.test(target)) {
    return null;
  }
  const mode = nodeArgs === null && !windows ? constants.X_OK : constants.R_OK;
  accessSync(target, mode | (localBinDir !== undefined && !windows ? constants.X_OK : 0));
  return { binPath: target, nodeArgs, binName: name, packageDir };
}

function isContained(root: string, path: string): boolean {
  const child = relative(root, path);
  return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function findCachedPackageDir(npxDir: string, spec: ParsedPackageSpec): Lookup<string> {
  try {
    const dirs = readdirSync(npxDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ name: entry.name, mtime: safeStatMtime(join(npxDir, entry.name)) }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const dir of dirs) {
      const path = join(npxDir, dir.name, "node_modules", spec.packageName);
      const pkg = readPackage(path);
      if (pkg.status === "delegate") {
        return pkg;
      }
      if (pkg.status === "resolved" && matchesVersion(pkg.entry, spec)) {
        return { status: "resolved", entry: path };
      }
    }
    return { status: "miss" };
  } catch (error) {
    return { status: isMissing(error) ? "miss" : "delegate" };
  }
}

function readNodeArgs(binPath: string): string[] | null {
  const fd = openSync(binPath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const buf = Buffer.alloc(256);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    const text = buf.toString("utf8", 0, bytesRead);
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
}

function parseNodeShebang(shebang: string): string[] | null {
  const [interpreter, ...words] = shebang.trim().split(/[ \t]+/);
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

const activeNpmChildren = new Set<ChildProcess>();

function terminateActiveNpmChildren(): void {
  for (const child of activeNpmChildren) {
    terminateChildProcess(child, true);
    const { pid } = child;
    if (pid !== undefined) {
      try {
        // Exit cannot wait for the normal grace timer to kill a resistant process group.
        process.kill(-pid, "SIGKILL");
      } catch {
        // The group already exited.
      }
    }
  }
}

function trackNpmChild(child: ChildProcess): void {
  if (activeNpmChildren.size === 0) {
    process.on("exit", terminateActiveNpmChildren);
  }
  activeNpmChildren.add(child);
  child.once("close", () => {
    activeNpmChildren.delete(child);
    if (activeNpmChildren.size === 0) {
      process.off("exit", terminateActiveNpmChildren);
    }
  });
}

function runNpm(
  command: string,
  args: string[],
  {
    cwd,
    env,
    timeout,
    capture,
    signal,
  }: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeout: number;
    capture: boolean;
    signal: AbortSignal | undefined;
  },
): Promise<string | null> {
  throwIfAborted(signal);
  return new Promise<string | null>((complete) => {
    const detached = platform() !== "win32";
    const proc = spawn(command, args, {
      cwd,
      env,
      stdio: capture ? ["ignore", "pipe", "ignore"] : "ignore",
      detached,
      windowsHide: true,
    });
    if (detached && proc.pid !== undefined) {
      trackNpmChild(proc);
    }
    let stdout = "";
    let stopped = false;
    const finish = (value: string | null) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      complete(value);
    };
    const stop = () => {
      if (stopped) {
        return;
      }
      stopped = true;
      terminateChildProcess(proc, true);
      proc.stdout?.destroy();
    };
    const timer = setTimeout(stop, timeout);
    timer.unref();
    signal?.addEventListener("abort", stop, { once: true });
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 32_768) {
        stop();
      }
    });
    proc.once("close", (code) => {
      finish(!stopped && code === 0 ? stdout.trim() : null);
    });
    proc.once("error", () => finish(null));
  }).catch(() => null);
}

interface NpmLookup<T> {
  readonly controller: AbortController;
  waiters: number;
  readonly promise: Promise<T | null>;
}

const npmCacheDirInFlight = new Map<string, NpmLookup<string>>();

async function waitForNpmLookup<T>(
  lookup: NpmLookup<T>,
  signal: AbortSignal | undefined,
): Promise<T | null> {
  lookup.waiters++;
  try {
    return await abortable(lookup.promise, signal);
  } finally {
    lookup.waiters--;
    if (lookup.waiters === 0 && signal?.aborted === true) {
      lookup.controller.abort(signal.reason);
      await lookup.promise.catch(() => undefined);
    }
  }
}

async function shareNpmLookup<T>(
  inFlight: Map<string, NpmLookup<T>>,
  key: string,
  signal: AbortSignal | undefined,
  start: (signal: AbortSignal) => Promise<T | null>,
): Promise<T | null> {
  for (;;) {
    throwIfAborted(signal);
    const pending = inFlight.get(key);
    if (pending === undefined) {
      const controller = new AbortController();
      const lookup: NpmLookup<T> = {
        controller,
        waiters: 0,
        promise: start(controller.signal).finally(() => inFlight.delete(key)),
      };
      inFlight.set(key, lookup);
      return waitForNpmLookup(lookup, signal);
    }
    if (!pending.controller.signal.aborted) {
      return waitForNpmLookup(pending, signal);
    }
    // Let the canceled child close before retrying the same lookup.
    await abortable(pending.promise, signal);
  }
}

async function getNpmCacheDir(
  npmCommand: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string | null> {
  const cache = Object.entries(env).findLast(
    ([key, value]) => /^npm_config_cache$/i.test(key) && value !== undefined && value !== "",
  )?.[1];
  if (cache !== undefined && isAbsolute(cache) && !cache.includes("${")) {
    return normalizeCachePath(cwd, cache);
  }
  const key = createHash("sha256")
    .update(JSON.stringify([npmCommand, cwd, env]))
    .digest("hex");
  return shareNpmLookup(npmCacheDirInFlight, key, signal, async (sharedSignal) => {
    const value = await runNpm(npmCommand, ["config", "get", "cache"], {
      cwd,
      env,
      timeout: NPM_CONFIG_TIMEOUT_MS,
      capture: true,
      signal: sharedSignal,
    });
    return value !== null && value !== "" && !/[\r\n\0]/.test(value)
      ? normalizeCachePath(cwd, value)
      : null;
  });
}

function normalizeCachePath(cwd: string, value: string): string {
  const path = resolve(cwd, value);
  return safeRealpath(path) ?? path;
}

function safeRealpath(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

function safeStatMtime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}
