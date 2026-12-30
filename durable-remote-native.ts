import { posix } from "node:path";
import type { Context, ContextKey } from "@earendil-works/chord/context";
import { parseJsonConfig } from "./config-imports.ts";
import { parseNativePiGlobalConfigText } from "./config-native-pi.ts";
import {
  buildNativePolicyOverrideEntry,
  type NativeServerPolicy,
} from "./config-native-pi-exposure.ts";
import {
  findAdapterOnlyServerKeys,
  findAdapterOnlyTopLevelKeys,
  warnNativeEntry,
  type NativeEntryContext,
} from "./config-native-pi-oauth.ts";
import type { McpConfig, NativeToolExposure, ServerEntry } from "./config-types.ts";
import { configuredTransportFields, isConfigObject } from "./config-validation.ts";
import type { DurableContext } from "./durable-types.ts";
import { copyLiteralSecretFields } from "./literal-secrets.ts";
import { writeTerminalWarn } from "./logger.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import { NATIVE_OVERRIDE_KEYS, nativeTimeoutProtocol } from "./roam/native-config.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import { isCommandSecret } from "./utils.ts";

// The standalone adapter cannot load Chord or Pi telemetry at runtime.
const noop = () => undefined;
const counter = Object.freeze({ add: noop });
const histogram = Object.freeze({ record: noop });
const NOOP_TELEMETRY_SPAN: Context["telemetry"] = Object.freeze<Context["telemetry"]>({
  metrics: Object.freeze({
    counter: () => counter,
    upDownCounter: () => counter,
    histogram: () => histogram,
  }),
  propagation: Object.freeze({ inject: noop, extract: () => NOOP_TELEMETRY_SPAN }),
  startSpan: async (_options, callback) => callback(NOOP_TELEMETRY_SPAN),
  addLink: noop,
  addEvent: noop,
  setAttributes: noop,
  setStatus: noop,
});

export interface ChordContextModule {
  readonly BACKGROUND_CONTEXT: Context;
  readonly withAbortSignal: (signal: AbortSignal, context: Context) => Context;
  readonly withoutAbortSignal: (context: Context) => Context;
}

export function isChordContext(context: DurableContext | undefined): context is Context {
  return typeof asObjectRecord(context)?.value === "function";
}

function fallbackMissingChordContext(abortSignal: AbortSignal | undefined): Context {
  // Chord children inherit these through value(), not the parent's properties. The
  // private keys aren't exported, and the standalone adapter has no Chord runtime.
  function value<T>(key: ContextKey<T>): T | undefined;
  function value(key: Pick<ContextKey<unknown>, "token">): unknown {
    const description = typeof key.token === "symbol" ? key.token.description : undefined;
    if (description === "chord.abortSignal") {
      return abortSignal;
    }
    return description === "chord.telemetry" ? NOOP_TELEMETRY_SPAN : undefined;
  }
  return Object.freeze({
    abortSignal,
    telemetry: NOOP_TELEMETRY_SPAN,
    value,
    toString: () => "[Context DurableFallback]",
  });
}

function forwardMissingChordContext(
  parent: Context,
  signal: AbortSignal | undefined,
  replaceAbortSignal = false,
): Context {
  let abortSignal: AbortSignal | undefined;
  if (replaceAbortSignal) {
    abortSignal = signal;
  } else if (signal === undefined || signal === parent.abortSignal) {
    abortSignal = parent.abortSignal;
  } else {
    abortSignal = combineAbortSignals(parent.abortSignal, signal);
  }
  function value<T>(key: ContextKey<T>): T | undefined;
  function value(key: ContextKey<unknown>): unknown {
    if (typeof key.token === "symbol" && key.token.description === "chord.abortSignal") {
      return abortSignal;
    }
    return parent.value(key);
  }
  return {
    get abortSignal() {
      return abortSignal;
    },
    get telemetry() {
      return parent.telemetry;
    },
    value,
    toString() {
      return parent.toString();
    },
  };
}

function resolveChordEnvAbortSignal(
  context: DurableContext | undefined,
  signal: AbortSignal | undefined,
  ignoreContextAbort: boolean,
): AbortSignal | undefined {
  if (ignoreContextAbort) {
    return signal;
  }
  if (context?.abortSignal === signal) {
    return signal;
  }
  return combineAbortSignals(context?.abortSignal, signal);
}

export function buildChordEnvContext(
  chord: ChordContextModule | undefined,
  context: DurableContext | undefined,
  signal: AbortSignal | undefined,
  ignoreContextAbort = false,
): DurableContext {
  const parent = isChordContext(context) ? context : undefined;
  if (parent) {
    const canReuseParent = ignoreContextAbort
      ? parent.abortSignal === undefined && signal === undefined
      : signal === undefined || signal === parent.abortSignal;
    if (canReuseParent) {
      return parent;
    }
  }
  const abortSignal = resolveChordEnvAbortSignal(context, signal, ignoreContextAbort);
  if (!chord) {
    if (parent) {
      return forwardMissingChordContext(parent, signal, ignoreContextAbort);
    }
    return fallbackMissingChordContext(abortSignal);
  }
  let base: Context;
  if (parent) {
    base = ignoreContextAbort ? chord.withoutAbortSignal(parent) : parent;
  } else {
    base = chord.BACKGROUND_CONTEXT;
  }
  return abortSignal === undefined ? base : chord.withAbortSignal(abortSignal, base);
}

export interface RemoteServerSourceLayer {
  readonly filePath: string;
  readonly definition: ServerEntry;
  /** The layer was applied before worker-local configuration and may be overridden by it. */
  readonly beforeWorkerLocal?: boolean;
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

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/u;
const WINDOWS_DRIVE_ROOT_RE = /^[A-Za-z]:\/$/u;
const WINDOWS_DRIVE_ONLY_RE = /^[A-Za-z]:$/u;
const UNC_PATH_RE = /^\/\/[^/]+\/[^/]+/u;
const UNC_SHARE_ROOT_RE = /^\/\/[^/]+\/[^/]+$/u;

export function normalizeRemoteDir(value: string): string {
  const isUnc = value.startsWith("\\\\") || UNC_PATH_RE.test(value);
  const slashed =
    WINDOWS_DRIVE_PREFIX_RE.test(value) || value.startsWith("\\\\")
      ? value.replaceAll("\\", "/")
      : value;
  let normalized = posix.normalize(slashed);
  if (isUnc && !normalized.startsWith("//")) {
    normalized = `/${normalized}`;
  }
  if (
    normalized.length > 1 &&
    normalized.endsWith("/") &&
    !WINDOWS_DRIVE_ROOT_RE.test(normalized)
  ) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function isNormalizedRemoteAbsolute(value: string): boolean {
  return value.startsWith("/") || WINDOWS_DRIVE_PREFIX_RE.test(value);
}

export function parentRemoteDir(current: string): string {
  if (WINDOWS_DRIVE_ROOT_RE.test(current) || UNC_SHARE_ROOT_RE.test(current)) {
    return current;
  }
  const parent = posix.dirname(current);
  return WINDOWS_DRIVE_ONLY_RE.test(parent) ? `${parent}/` : parent;
}

function resolveNativeExposureValue(value: unknown): NativeToolExposure | undefined {
  if (value === "codemode-deferred") {
    return "codemode";
  }
  return value === "codemode" || value === "deferred" || value === "direct" || value === "hidden"
    ? value
    : undefined;
}

function normalizeToolExposureMap(
  rawToolExposure: unknown,
  fallbackExposure: NativeToolExposure | undefined,
): Record<string, unknown> | undefined {
  if (rawToolExposure !== undefined && !isConfigObject(rawToolExposure)) {
    return undefined;
  }
  const toolExposure: Record<string, unknown> = {};
  if (isConfigObject(rawToolExposure)) {
    for (const [tool, exposure] of Object.entries(rawToolExposure)) {
      toolExposure[tool] = exposure === "codemode-deferred" ? "codemode" : exposure;
    }
  }
  if (fallbackExposure !== undefined && !Object.hasOwn(toolExposure, "*")) {
    toolExposure["*"] = fallbackExposure;
  }
  return toolExposure;
}

export function normalizeNativeServerRecord(raw: unknown): unknown {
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
  const fallbackExposure = resolveNativeExposureValue(normalized.exposure);
  if (fallbackExposure !== undefined || isConfigObject(normalized.toolExposure)) {
    const toolExposure = normalizeToolExposureMap(normalized.toolExposure, fallbackExposure);
    if (toolExposure !== undefined) {
      normalized.toolExposure = toolExposure;
      if (fallbackExposure !== undefined) {
        delete normalized.exposure;
      }
    }
  }
  return normalized;
}

function parseRemoteNativeToolExposure(
  raw: unknown,
): Record<string, NativeToolExposure> | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isConfigObject(raw)) {
    return null;
  }
  const result: Record<string, NativeToolExposure> = {};
  for (const [tool, value] of Object.entries(raw)) {
    const resolved = resolveNativeExposureValue(value);
    if (resolved === undefined) {
      return null;
    }
    result[tool] = resolved;
  }
  return result;
}

function resolveRemoteDisabledOverride(enabled: boolean | undefined): Partial<ServerEntry> {
  if (enabled === false) {
    return { disabled: true };
  }
  return enabled === true ? { disabled: false } : {};
}

function mapRemoteNativeOverrideEntry(
  raw: Record<string, unknown>,
  ctx: NativeEntryContext,
  existingServers: Readonly<Record<string, ServerEntry>>,
  nativePolicies: ReadonlyMap<string, NativeServerPolicy> | undefined,
): { readonly entry: ServerEntry; readonly replacesExisting: boolean } | null {
  const extra = Object.keys(raw).filter((key) => !NATIVE_OVERRIDE_KEYS.has(key));
  if (extra.length > 0) {
    return warnNativeEntry(
      ctx,
      `an override without command or url can only set enabled, exposure, or toolExposure (unexpected: ${extra.join(", ")})`,
    );
  }
  if (!Object.hasOwn(existingServers, ctx.serverName)) {
    return warnNativeEntry(
      ctx,
      'needs "command" or "url", or a lower-precedence server to override',
    );
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    return warnNativeEntry(ctx, "enabled must be a boolean");
  }
  const exposure =
    raw.exposure === undefined ? undefined : resolveNativeExposureValue(raw.exposure);
  if (raw.exposure !== undefined && exposure === undefined) {
    return warnNativeEntry(ctx, "unsupported exposure value");
  }
  const toolExposure = parseRemoteNativeToolExposure(raw.toolExposure);
  if (toolExposure === null) {
    return warnNativeEntry(ctx, "toolExposure must map tool names to valid exposures");
  }
  return buildNativePolicyOverrideEntry({
    base: {
      ...(typeof raw.enabled === "boolean" ? { enabled: raw.enabled } : {}),
      ...(exposure !== undefined ? { exposure } : {}),
      ...(toolExposure !== undefined ? { toolExposure } : {}),
    },
    existing: existingServers[ctx.serverName],
    nativePolicy: nativePolicies?.get(ctx.serverName),
    resolveDisabled: resolveRemoteDisabledOverride,
  });
}

function parseRemoteNativeRoot(rawText: string, filePath: string): Record<string, unknown> | null {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  let parsed: unknown;
  try {
    parsed = parseJsonConfig(text);
  } catch (error) {
    writeTerminalWarn(`Failed to load native Pi MCP config from ${filePath}:`, error);
    return null;
  }
  if (!isConfigObject(parsed)) {
    writeTerminalWarn(`Failed to load native Pi MCP config from ${filePath}: expected an object`);
    return null;
  }
  const adapterTopKeys = findAdapterOnlyTopLevelKeys(parsed);
  if (adapterTopKeys.length > 0) {
    writeTerminalWarn(
      `Skipped ${filePath}: top-level adapter-only fields (${adapterTopKeys.join(", ")}) look like a legacy adapter config; move it to .pi/fitch-mcp-adapter/mcp.json`,
    );
    return null;
  }
  return parsed;
}

function isRemoteNativeOverrideCandidate(entry: unknown): entry is Record<string, unknown> {
  return (
    isConfigObject(entry) &&
    entry.command === undefined &&
    entry.url === undefined &&
    entry.type === undefined &&
    findAdapterOnlyServerKeys(entry).length === 0
  );
}

export function parseRemoteNativeProjectConfigText(
  rawText: string,
  filePath: string,
  projectRoot: string,
  existingServers: Readonly<Record<string, ServerEntry>>,
  nativePolicies: ReadonlyMap<string, NativeServerPolicy> | undefined,
): {
  readonly config: McpConfig;
  readonly replacedServers: ReadonlySet<string>;
  readonly policyOnlyOverrides: ReadonlySet<string>;
} | null {
  const parsed = parseRemoteNativeRoot(rawText, filePath);
  if (parsed === null) {
    return null;
  }
  if (parsed.mcpServers === undefined) {
    return {
      config: { mcpServers: {} },
      replacedServers: new Set(),
      policyOnlyOverrides: new Set(),
    };
  }
  if (!isConfigObject(parsed.mcpServers)) {
    writeTerminalWarn(
      `Failed to load native Pi MCP config from ${filePath}: mcpServers must be an object`,
    );
    return null;
  }
  const definitionInputs: Record<string, unknown> = {};
  const overrideInputs: Array<[string, Record<string, unknown>]> = [];
  for (const [serverName, entry] of Object.entries(parsed.mcpServers)) {
    if (isRemoteNativeOverrideCandidate(entry)) {
      overrideInputs.push([serverName, entry]);
    } else {
      definitionInputs[serverName] = entry;
    }
  }
  const definitions =
    Object.keys(definitionInputs).length > 0
      ? parseNativePiGlobalConfigText(
          JSON.stringify({ mcpServers: definitionInputs }),
          filePath,
          projectRoot,
          { expandLocalPaths: false },
        )
      : undefined;
  const mcpServers: Record<string, ServerEntry> = { ...definitions?.config.mcpServers };
  const replacedServers = new Set<string>(definitions?.replacedServers);
  const policyOnlyOverrides = new Set<string>();
  for (const [serverName, rawEntry] of overrideInputs) {
    const mapped = mapRemoteNativeOverrideEntry(
      rawEntry,
      { filePath, serverName },
      existingServers,
      nativePolicies,
    );
    if (mapped === null) {
      continue;
    }
    const existing = existingServers[serverName];
    if (mapped.replacesExisting && existing !== undefined) {
      copyLiteralSecretFields(mapped.entry, existing);
    }
    mcpServers[serverName] = mapped.entry;
    policyOnlyOverrides.add(serverName);
    if (mapped.replacesExisting) {
      replacedServers.add(serverName);
    }
  }
  return { config: { mcpServers }, replacedServers, policyOnlyOverrides };
}
