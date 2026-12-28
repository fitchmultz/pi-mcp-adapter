import { posix, win32 } from "node:path";
import { throwIfAborted } from "./abort.ts";
import { validateConfigWithDiagnostics } from "./config-diagnostics.ts";
import { type ImportedConfig, parseImportedConfig, parseJsonConfig } from "./config-imports.ts";
import { expandImports, mergeConfigs } from "./config-merge.ts";
import { mergeOpenCodeConfigs } from "./config-opencode.ts";
import { importPaths } from "./config-paths.ts";
import type { ImportKind, McpConfig, NativeToolExposure, ServerEntry } from "./config-types.ts";
import { configuredTransportFields, isConfigObject } from "./config-validation.ts";
import type {
  DurableContext,
  DurableExecutionEnv,
  DurableMcpAdapterOptions,
} from "./durable-types.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import {
  isNativeOverrideEntry,
  nativeTimeoutProtocol,
  type NativeTimeoutProtocol,
} from "./roam/native-config.ts";
import { isAbortError } from "./runtime-owner.ts";
import { isCommandSecret } from "./utils.ts";

export { nativeTimeoutProtocol, type NativeTimeoutProtocol };

export interface RemoteServerSourceLayer {
  readonly filePath: string;
  readonly definition: ServerEntry;
  /** The layer was applied before worker-local configuration and may be overridden by it. */
  readonly beforeWorkerLocal?: boolean;
}

export async function expandRemoteImports(
  config: McpConfig,
  cwd: string,
  read: (path: string) => Promise<{ filePath: string; text: string | undefined }>,
): Promise<McpConfig> {
  if (config.imports === undefined || config.imports.length === 0) {
    return config;
  }
  const paths = importPaths("remote");
  const imports = new Map<ImportKind, ImportedConfig>();
  for (const kind of config.imports) {
    let openCode: Record<string, unknown> = {};
    for (const candidate of paths[kind]) {
      // A global adapter file cannot opt into project-relative imports.
      if (!candidate.startsWith("~/")) {
        continue;
      }
      const { filePath, text } = await read(candidate);
      if (text === undefined) {
        continue;
      }
      let value: unknown;
      try {
        value = parseImportedConfig(filePath, text);
      } catch (error) {
        throw new Error(`Invalid MCP import in "${filePath}"`, { cause: error });
      }
      if (kind !== "opencode") {
        imports.set(kind, { path: filePath, value });
        break;
      }
      if (isConfigObject(value)) {
        openCode = mergeOpenCodeConfigs(openCode, value);
        imports.set(kind, { path: filePath, value: openCode });
      }
    }
  }
  return expandImports(config, cwd, false, (kind) => imports.get(kind) ?? null);
}

const WORKER_ENV_INTERPOLATION_RE = /\$\{\w+\}|\$env:\w+|\{env:\w+\}/;

function isWorkerEvaluatedSecretExpr(value: unknown): boolean {
  return (
    typeof value === "string" && (isCommandSecret(value) || WORKER_ENV_INTERPOLATION_RE.test(value))
  );
}

function findMatchingOAuthSecretField(
  remoteValue: unknown,
  finalValue: unknown,
  prefix: string,
): string | undefined {
  if (typeof remoteValue === "string") {
    return isWorkerEvaluatedSecretExpr(remoteValue) && finalValue === remoteValue
      ? prefix
      : undefined;
  }
  const remote = asObjectRecord(remoteValue);
  const final = asObjectRecord(finalValue);
  if (!remote || !final) {
    return undefined;
  }
  for (const [key, value] of Object.entries(remote)) {
    const found = findMatchingOAuthSecretField(value, final[key], `${prefix}.${key}`);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function findMatchingRecordSecretField(
  remoteMap: Record<string, string> | undefined,
  finalMap: Record<string, string> | undefined,
  prefix: string,
): string | undefined {
  if (!remoteMap || !finalMap) {
    return undefined;
  }
  for (const [key, value] of Object.entries(remoteMap)) {
    if (isWorkerEvaluatedSecretExpr(value) && finalMap[key] === value) {
      return `${prefix}.${key}`;
    }
  }
  return undefined;
}

function findInheritedRemoteSecretField(
  remoteDef: ServerEntry,
  finalDef: ServerEntry,
): string | undefined {
  if (
    typeof remoteDef.bearerTokenEnv === "string" &&
    remoteDef.bearerTokenEnv !== "" &&
    finalDef.bearerTokenEnv === remoteDef.bearerTokenEnv
  ) {
    return "bearerTokenEnv";
  }
  for (const field of ["bearerToken", "url", "cwd", "command", "socket"] as const) {
    if (isWorkerEvaluatedSecretExpr(remoteDef[field]) && finalDef[field] === remoteDef[field]) {
      return field;
    }
  }
  if (
    Array.isArray(remoteDef.args) &&
    Array.isArray(finalDef.args) &&
    remoteDef.args.some(
      (arg) => isWorkerEvaluatedSecretExpr(arg) && finalDef.args?.includes(arg) === true,
    )
  ) {
    return "args";
  }
  return (
    findMatchingRecordSecretField(remoteDef.env, finalDef.env, "env") ??
    findMatchingRecordSecretField(remoteDef.headers, finalDef.headers, "headers") ??
    findMatchingOAuthSecretField(remoteDef.oauth, finalDef.oauth, "oauth")
  );
}

/** Reject remote-sourced server fields that would evaluate worker secrets or use socket transport. */
export function assertNoRemoteDynamicSecrets(
  servers: Readonly<Record<string, ServerEntry>>,
  remoteSources: ReadonlyMap<string, readonly RemoteServerSourceLayer[]>,
  workerLocalServers: Readonly<Record<string, ServerEntry>> = {},
): void {
  for (const [serverName, finalDef] of Object.entries(servers)) {
    const layers = remoteSources.get(serverName);
    if (!layers) {
      continue;
    }
    const localDef = workerLocalServers[serverName];
    const finalSocket =
      typeof finalDef.socket === "string" && finalDef.socket.trim() !== ""
        ? finalDef.socket
        : undefined;
    for (const { filePath, definition, beforeWorkerLocal } of layers) {
      const inheritedDefinition =
        beforeWorkerLocal === true && localDef !== undefined
          ? withoutWorkerLocalFields(definition, localDef)
          : definition;
      const field = findInheritedRemoteSecretField(inheritedDefinition, finalDef);
      if (field !== undefined) {
        throw new Error(
          `Remote MCP config "${filePath}" server "${serverName}" uses worker-evaluated secret or environment syntax in "${field}", which is not allowed for remote-sourced definitions`,
        );
      }
      if (
        finalSocket !== undefined &&
        typeof inheritedDefinition.socket === "string" &&
        inheritedDefinition.socket.trim() !== ""
      ) {
        throw new Error(
          `Remote MCP config "${filePath}" server "${serverName}" uses socket transport "${finalSocket}", which is not available from a remote machine`,
        );
      }
    }
  }
}

/** Drop fields supplied by a higher-precedence worker-local layer before blaming a remote layer. */
function withoutWorkerLocalFields(
  remoteDefinition: ServerEntry,
  localDefinition: ServerEntry,
): ServerEntry {
  const inherited: Record<string, unknown> = { ...remoteDefinition };
  for (const [key, value] of Object.entries(localDefinition)) {
    if (value !== undefined) {
      delete inherited[key];
    }
  }
  const localTransport = configuredTransportFields(localDefinition);
  if (localTransport.length > 0 || localDefinition.socket === null) {
    delete inherited.socket;
  }
  return inherited;
}

function isNativeExposureValue(value: unknown): value is NativeToolExposure {
  return value === "codemode" || value === "deferred" || value === "direct" || value === "hidden";
}

function normalizeNativeServerRecord(raw: unknown): unknown {
  if (!isConfigObject(raw)) {
    return raw;
  }
  const normalized: Record<string, unknown> = { ...raw };
  if (typeof normalized.enabled === "boolean") {
    normalized.disabled ??= !normalized.enabled;
    delete normalized.enabled;
  }
  const native = nativeTimeoutProtocol(normalized);
  if (native.protocolVersion !== undefined) {
    delete normalized.protocol;
    normalized.protocolVersion ??= native.protocolVersion;
  }
  if (native.requestTimeoutMs !== undefined) {
    delete normalized.timeout;
    normalized.requestTimeoutMs ??= native.requestTimeoutMs;
  }
  const rawExposure =
    normalized.exposure === "codemode-deferred" ? "codemode" : normalized.exposure;
  if (isNativeExposureValue(rawExposure)) {
    const rawToolExposure = normalized.toolExposure;
    if (rawToolExposure === undefined || isConfigObject(rawToolExposure)) {
      const toolExposure: Record<string, unknown> = {};
      if (isConfigObject(rawToolExposure)) {
        for (const [tool, exposure] of Object.entries(rawToolExposure)) {
          toolExposure[tool] = exposure;
        }
      }
      if (!Object.hasOwn(toolExposure, "*")) {
        toolExposure["*"] = rawExposure;
      }
      normalized.toolExposure = toolExposure;
      delete normalized.exposure;
    }
  }
  return normalized;
}

/** Parse and validate MCP config text, propagating file-qualified syntax or schema errors. */
export function parseConfigTextStrict(
  rawText: string,
  filePath: string,
  existingServers?: Readonly<Record<string, ServerEntry>>,
): McpConfig {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  if (text.trim() === "") {
    return { mcpServers: {} };
  }
  let parsed: unknown;
  try {
    parsed = parseJsonConfig(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid MCP config in "${filePath}": ${detail}`, { cause: error });
  }
  if (!isConfigObject(parsed)) {
    throw new Error(`Invalid MCP config in "${filePath}": MCP config root must be a JSON object`);
  }
  const rawServers = parsed.mcpServers;
  let normalizedObj: Record<string, unknown> = parsed;
  if (isConfigObject(rawServers)) {
    const mcpServers: Record<string, unknown> = {};
    for (const [name, entry] of Object.entries(rawServers)) {
      if (
        isConfigObject(entry) &&
        isNativeOverrideEntry(entry) &&
        existingServers !== undefined &&
        !Object.hasOwn(existingServers, name)
      ) {
        continue;
      }
      mcpServers[name] = normalizeNativeServerRecord(entry);
    }
    normalizedObj = { ...parsed, mcpServers };
  }
  const { config, errors } = validateConfigWithDiagnostics(normalizedObj, filePath);
  const fatal = errors.filter((entry) => entry.severity === "error");
  if (fatal.length > 0) {
    throw new Error(
      `Invalid MCP config in "${filePath}": ${fatal.map((entry) => entry.message).join("; ")}`,
    );
  }
  return config;
}

function isEnvStringFn(
  value: unknown,
): value is (this: DurableExecutionEnv, arg: string, context: DurableContext) => Promise<unknown> {
  return typeof value === "function";
}

function isEnvJoinFn(
  value: unknown,
): value is (
  this: DurableExecutionEnv,
  parts: string[],
  context: DurableContext,
) => Promise<unknown> {
  return typeof value === "function";
}

export function isRemoteEnv(
  env: DurableExecutionEnv | undefined,
  options: DurableMcpAdapterOptions,
): boolean {
  if (!env) {
    return false;
  }
  return options.readEnvTextFile !== undefined || env.id !== "local";
}

export async function resolveRemotePath(
  env: DurableExecutionEnv,
  pathOrParts: string | string[],
  context: DurableContext,
): Promise<string> {
  const rec = asObjectRecord(env);
  throwIfAborted(context.abortSignal);
  if (Array.isArray(pathOrParts)) {
    const path = posix.join(...pathOrParts);
    const joinFn = rec?.joinPath;
    if (!isEnvJoinFn(joinFn)) {
      return path;
    }
    const result = await joinFn.call(env, pathOrParts, context);
    return unwrapEnvResult(result, "resolve", path, context) ?? path;
  }
  const absFn = rec?.absolutePath;
  if (!isEnvStringFn(absFn)) {
    return pathOrParts;
  }
  const result = await absFn.call(env, pathOrParts, context);
  return unwrapEnvResult(result, "resolve", pathOrParts, context) ?? pathOrParts;
}

const ENV_REF_PREFIX = /^(?:\$\{\w+\}|\$env:\w+|\{env:\w+\})/;

function isRemoteHomePath(value: string): boolean {
  return value === "~" || value.startsWith("~/") || value.startsWith("~\\");
}

// DurableExecutionEnv has no target platform field, so recognize both path flavors.
function isRemoteAbsolutePath(value: string): boolean {
  return posix.isAbsolute(value) || win32.isAbsolute(value);
}

/** Match local project cwd resolution using target-side path primitives. */
async function resolveRemoteProjectCwd(
  env: DurableExecutionEnv,
  value: string,
  projectRoot: string,
  context: DurableContext,
): Promise<string> {
  if (ENV_REF_PREFIX.test(value) || isCommandSecret(value)) {
    return value;
  }
  if (isRemoteHomePath(value)) {
    const homePath = value.startsWith("~\\") ? `~/${value.slice(2)}` : value;
    return resolveRemotePath(env, homePath, context);
  }
  if (isRemoteAbsolutePath(value)) {
    return resolveRemotePath(env, value, context);
  }
  return resolveRemotePath(env, [projectRoot, value], context);
}

async function resolveRemoteProjectCwds(
  config: McpConfig,
  env: DurableExecutionEnv,
  projectRoot: string,
  context: DurableContext,
): Promise<McpConfig> {
  let changed = false;
  const mcpServers: Record<string, ServerEntry> = {};
  for (const [name, entry] of Object.entries(config.mcpServers)) {
    if (typeof entry.cwd === "string" && entry.cwd !== "") {
      const resolved = await resolveRemoteProjectCwd(env, entry.cwd, projectRoot, context);
      if (resolved !== entry.cwd) {
        mcpServers[name] = { ...entry, cwd: resolved };
        changed = true;
        continue;
      }
    }
    mcpServers[name] = entry;
  }
  return changed ? { ...config, mcpServers } : config;
}

function formatEnvFailure(error: unknown): string {
  const err = asObjectRecord(error);
  if (typeof err?.message === "string" && err.message !== "") {
    return err.message;
  }
  if (typeof err?.code === "string" && err.code !== "") {
    return err.code;
  }
  if (typeof error === "string" && error !== "") {
    return error;
  }
  return "unreadable file";
}

function unwrapEnvResult(
  raw: unknown,
  operation: "read" | "resolve",
  path: string,
  context: DurableContext,
): string | undefined {
  throwIfAborted(context.abortSignal);
  const result = asObjectRecord(raw);
  if (result?.ok === true && typeof result.value === "string") {
    return result.value;
  }
  if (result?.ok !== false) {
    return undefined;
  }
  const code = asObjectRecord(result.error)?.code;
  if (code === "aborted") {
    throw new DOMException("Aborted", "AbortError");
  }
  if (operation === "read" && code === "not_found") {
    return undefined;
  }
  throw new Error(
    `Failed to ${operation} remote MCP config "${path}": ${formatEnvFailure(result.error)}`,
  );
}

export async function readEnvFile(
  env: DurableExecutionEnv,
  path: string,
  context: DurableContext,
  customReader: DurableMcpAdapterOptions["readEnvTextFile"],
): Promise<string | undefined> {
  const signal = context.abortSignal;
  throwIfAborted(signal);
  if (customReader !== undefined) {
    const text = await customReader({ env, path, ...(signal !== undefined ? { signal } : {}) });
    throwIfAborted(signal);
    return text;
  }
  const readFn = asObjectRecord(env)?.readTextFile;
  if (!isEnvStringFn(readFn)) {
    return undefined;
  }
  return unwrapEnvResult(await readFn.call(env, path, context), "read", path, context);
}

async function probeEnvResult(
  fn: (this: DurableExecutionEnv, arg: string, context: DurableContext) => Promise<unknown>,
  env: DurableExecutionEnv,
  arg: string,
  context: DurableContext,
): Promise<Record<string, unknown> | undefined> {
  const result = asObjectRecord(await fn.call(env, arg, context));
  throwIfAborted(context.abortSignal);
  return result;
}

function envFailureCode(result: Record<string, unknown>): unknown {
  return asObjectRecord(result.error)?.code;
}

function throwIfEnvAborted(result: Record<string, unknown>): void {
  if (result.ok === false && envFailureCode(result) === "aborted") {
    throw new DOMException("Aborted", "AbortError");
  }
}

async function remoteExistsViaStat(
  env: DurableExecutionEnv,
  rec: Record<string, unknown> | undefined,
  path: string,
  context: DurableContext,
): Promise<boolean | undefined> {
  const existsFn = rec?.exists;
  if (!isEnvStringFn(existsFn)) {
    return undefined;
  }
  const result = await probeEnvResult(existsFn, env, path, context);
  if (result?.ok === true && typeof result.value === "boolean") {
    return result.value;
  }
  if (result?.ok !== false) {
    return undefined;
  }
  throwIfEnvAborted(result);
  return envFailureCode(result) === "not_supported" ? undefined : false;
}

async function remoteExistsViaRead(
  env: DurableExecutionEnv,
  rec: Record<string, unknown> | undefined,
  path: string,
  context: DurableContext,
): Promise<boolean | undefined> {
  const readFn = rec?.readTextFile;
  if (!isEnvStringFn(readFn)) {
    return undefined;
  }
  const result = await probeEnvResult(readFn, env, path, context);
  if (result?.ok === true) {
    return true;
  }
  if (result?.ok !== false) {
    return undefined;
  }
  throwIfEnvAborted(result);
  const code = envFailureCode(result);
  if (code === "not_found") {
    return false;
  }
  return code === "is_directory" || code === "EISDIR" || code === "invalid";
}

async function remotePathExists(
  env: DurableExecutionEnv,
  path: string,
  context: DurableContext,
): Promise<boolean | undefined> {
  const rec = asObjectRecord(env);
  const stat = await remoteExistsViaStat(env, rec, path, context);
  return stat !== undefined ? stat : remoteExistsViaRead(env, rec, path, context);
}

async function remoteMarkerExists(
  env: DurableExecutionEnv,
  path: string,
  context: DurableContext,
  customReader: DurableMcpAdapterOptions["readEnvTextFile"],
): Promise<boolean> {
  const probed = await remotePathExists(env, path, context);
  if (probed !== undefined) {
    return probed;
  }
  if (customReader === undefined) {
    return false;
  }
  let markerText: string | undefined;
  try {
    markerText = await readEnvFile(env, path, context, customReader);
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    const code = asObjectRecord(error)?.code;
    return code === "is_directory" || code === "EISDIR";
  }
  if (markerText !== undefined) {
    return true;
  }
  // Readers that hide directories return undefined for an ordinary .git
  // directory; Git worktrees and submodules use a .git file handled above.
  const headPath = await resolveRemotePath(env, [path, "HEAD"], context);
  try {
    return (await readEnvFile(env, headPath, context, customReader)) !== undefined;
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    return false;
  }
}

async function resolveRemoteHome(
  env: DurableExecutionEnv,
  context: DurableContext,
): Promise<string | undefined> {
  const direct = await resolveRemotePath(env, "~", context);
  if (posix.isAbsolute(direct) && !direct.startsWith("~") && posix.basename(direct) !== "~") {
    return posix.normalize(direct);
  }
  const suffix = "/.config/pi/mcp.json";
  const marker = (await resolveRemotePath(env, `~${suffix}`, context)).replaceAll("\\", "/");
  if (!marker.endsWith(suffix)) {
    return undefined;
  }
  const home = marker.slice(0, -suffix.length);
  return home !== "" && (home.startsWith("/") || /^[A-Za-z]:\//u.test(home))
    ? posix.normalize(home)
    : undefined;
}

async function remoteProjectDirectories(
  env: DurableExecutionEnv,
  cwd: string,
  context: DurableContext,
  customReader: DurableMcpAdapterOptions["readEnvTextFile"],
): Promise<string[]> {
  const start = posix.normalize(cwd);
  const home = await resolveRemoteHome(env, context);
  const dirs: string[] = [];
  let current = start;
  while (true) {
    if (home !== undefined && current === home) {
      return [start];
    }
    dirs.push(current);
    const gitPath = await resolveRemotePath(env, [current, ".git"], context);
    if (await remoteMarkerExists(env, gitPath, context, customReader)) {
      return dirs;
    }
    const parent = posix.dirname(current);
    if (parent === current) {
      return [start];
    }
    current = parent;
  }
}

export async function mergeRemoteProjectLayers(input: {
  readonly base: McpConfig;
  readonly provenance: Map<string, string>;
  readonly remoteSources: Map<string, RemoteServerSourceLayer[]>;
  readonly options: DurableMcpAdapterOptions;
  readonly cwd: string;
  readonly env: DurableExecutionEnv;
  readonly includeNativePi: boolean;
  readonly context: DurableContext;
}): Promise<McpConfig> {
  const { options, cwd, env, includeNativePi, context, provenance, remoteSources } = input;
  const projectFiles: string[][] = [
    [".mcp.json"],
    ...(includeNativePi ? [[".pi", "mcp.json"]] : []),
    [".pi", "fitch-mcp-adapter", "mcp.json"],
  ];
  let directories: string[] | undefined;
  const projectDirectories = async (): Promise<string[]> => {
    directories ??= await remoteProjectDirectories(env, cwd, context, options.readEnvTextFile);
    return directories;
  };
  let merged = input.base;
  for (const relativeParts of projectFiles) {
    let remotePath: string | undefined;
    let rawText: string | undefined;
    let projectRoot: string | undefined;
    const cwdCandidate = await resolveRemotePath(env, [cwd, ...relativeParts], context);
    const cwdText = await readEnvFile(env, cwdCandidate, context, options.readEnvTextFile);
    if (cwdText !== undefined) {
      remotePath = cwdCandidate;
      rawText = cwdText;
      projectRoot = cwd;
    } else {
      for (const directory of await projectDirectories()) {
        if (posix.normalize(directory) === posix.normalize(cwd)) {
          continue;
        }
        const candidate = await resolveRemotePath(env, [directory, ...relativeParts], context);
        const text = await readEnvFile(env, candidate, context, options.readEnvTextFile);
        if (text !== undefined) {
          remotePath = candidate;
          rawText = text;
          projectRoot = directory;
          break;
        }
      }
    }
    if (rawText === undefined || remotePath === undefined || projectRoot === undefined) {
      continue;
    }
    const parsed = await resolveRemoteProjectCwds(
      parseConfigTextStrict(rawText, remotePath, merged.mcpServers),
      env,
      projectRoot,
      context,
    );
    for (const [name, def] of Object.entries(parsed.mcpServers)) {
      provenance.set(name, remotePath);
      const list = remoteSources.get(name) ?? [];
      list.push({ filePath: remotePath, definition: def });
      remoteSources.set(name, list);
    }
    merged = mergeConfigs(merged, parsed);
  }
  return merged;
}
