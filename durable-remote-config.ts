import { validateConfigWithDiagnostics } from "./config-diagnostics.ts";
import { type ImportedConfig, parseImportedConfig, parseJsonConfig } from "./config-imports.ts";
import { expandImports } from "./config-merge.ts";
import { importPaths } from "./config-paths.ts";
import type { ImportKind, McpConfig, NativeToolExposure, ServerEntry } from "./config-types.ts";
import { isConfigObject } from "./config-validation.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import { isCommandSecret } from "./utils.ts";

export interface RemoteServerSourceLayer {
  readonly filePath: string;
  readonly definition: ServerEntry;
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
    for (const candidate of paths[kind]) {
      // A global adapter file cannot opt into project-relative imports.
      if (!candidate.startsWith("~/")) {
        continue;
      }
      const { filePath, text } = await read(candidate);
      if (text === undefined) {
        continue;
      }
      try {
        imports.set(kind, { path: filePath, value: parseImportedConfig(filePath, text) });
      } catch (error) {
        throw new Error(`Invalid MCP import in "${filePath}"`, { cause: error });
      }
      break;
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

/** Reject remote-sourced server fields that would evaluate worker env vars or local `!` commands. */
export function assertNoRemoteDynamicSecrets(
  servers: Readonly<Record<string, ServerEntry>>,
  remoteSources: ReadonlyMap<string, readonly RemoteServerSourceLayer[]>,
): void {
  for (const [serverName, finalDef] of Object.entries(servers)) {
    const layers = remoteSources.get(serverName);
    if (!layers) {
      continue;
    }
    for (const { filePath, definition } of layers) {
      const field = findInheritedRemoteSecretField(definition, finalDef);
      if (field !== undefined) {
        throw new Error(
          `Remote MCP config "${filePath}" server "${serverName}" uses worker-evaluated secret or environment syntax in "${field}", which is not allowed for remote-sourced definitions`,
        );
      }
    }
  }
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
    if (!normalized.enabled && normalized.disabled === undefined) {
      normalized.disabled = true;
    }
    delete normalized.enabled;
  }
  if (
    typeof normalized.timeout === "number" &&
    Number.isFinite(normalized.timeout) &&
    normalized.timeout > 0
  ) {
    if (normalized.requestTimeoutMs === undefined) {
      normalized.requestTimeoutMs = Math.round(normalized.timeout * 1000);
    }
    delete normalized.timeout;
  }
  const rawExposure =
    normalized.exposure === "codemode-deferred" ? "codemode" : normalized.exposure;
  if (isNativeExposureValue(rawExposure)) {
    const rawToolExposure = normalized.toolExposure;
    if (rawToolExposure === undefined || isConfigObject(rawToolExposure)) {
      normalized.toolExposure = { "*": rawExposure, ...rawToolExposure };
      delete normalized.exposure;
    }
  }
  return normalized;
}

/** Parse and validate MCP config text, propagating file-qualified syntax or schema errors. */
export function parseConfigTextStrict(rawText: string, filePath: string): McpConfig {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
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
  const normalizedObj: Record<string, unknown> = isConfigObject(rawServers)
    ? {
        ...parsed,
        mcpServers: Object.fromEntries(
          Object.entries(rawServers).map(([name, entry]) => [
            name,
            normalizeNativeServerRecord(entry),
          ]),
        ),
      }
    : parsed;
  const { config, errors } = validateConfigWithDiagnostics(normalizedObj, filePath);
  const fatal = errors.filter((entry) => entry.severity === "error");
  if (fatal.length > 0) {
    throw new Error(
      `Invalid MCP config in "${filePath}": ${fatal.map((entry) => entry.message).join("; ")}`,
    );
  }
  return config;
}

export function parseConfigText(rawText: string, filePath: string): McpConfig | null {
  try {
    return parseConfigTextStrict(rawText, filePath);
  } catch {
    return null;
  }
}
