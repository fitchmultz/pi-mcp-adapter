import {
  allow,
  arr,
  BACKGROUND_CONTEXT,
  checkValue,
  constant,
  type Context,
  type defineFacet,
  deny,
  forbidden,
  invalid,
  keyed,
  map,
  method,
  obj,
  type Reference,
  reportError,
  type Static,
  str,
  uuidv7,
} from "@earendil-works/pi-roam/v1";
import {
  type Applied,
  callerOfPrincipal,
  checkLocks,
  givesTo,
  policySnapshot,
  thingServer,
} from "@earendil-works/pi-roam/v1/server";
import { Secrets, valueUnavailable, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { mcpAdapterPlugin } from "./plugin.ts";
import {
  AdapterSettingsSnapshot,
  DEFAULT_SETTINGS_VALUES,
  DecryptedServerSecrets,
  isValidHttpHeaderName,
  McpAdapterServerSecrets,
  McpAdapterSettingsId,
  McpAdapterSettingsKind,
  PublicMcpServer,
  RemoveServerInput,
  serverNeedsActiveSecrets,
  serverUsesBearerToken,
  SETTING_FIELD_NAMES,
  settingFields,
  SettingsPatch,
  SettingsValues,
  type UpsertHttpServer,
  type UpsertMcpServer,
  UpsertServerInput,
  type UpsertStdioServer,
} from "./settings-contract.ts";

type RoamServerHost = Parameters<Parameters<typeof defineFacet>[0]>[0];
type SecretsGetter = {
  readonly get: (
    contract: typeof Secrets,
    params: Record<string, never>,
  ) => Promise<Reference<typeof Secrets>>;
};

const StoredConfiguration = obj({
  value: SettingsValues,
  servers: map(PublicMcpServer),
  secretsRevision: str(),
});

const Configurations = mcpAdapterPlugin.document("configuration", {
  version: 1,
  schema: StoredConfiguration,
  keyed: true,
  persist: true,
  initial: () => ({
    value: DEFAULT_SETTINGS_VALUES,
    servers: {},
    secretsRevision: "",
  }),
  checkpointWhen: () => true,
});

const StoredSecretRefs = obj({
  tokens: map(str()),
  retired: arr(str()),
});

const SecretRefs = mcpAdapterPlugin.document("server-secrets", {
  version: 1,
  schema: StoredSecretRefs,
  keyed: true,
  persist: true,
  initial: () => ({ tokens: {}, retired: [] }),
  checkpointWhen: () => true,
});

const SettingsStore = mcpAdapterPlugin.local("configuration", {
  version: 1,
  params: {},
  members: {
    configurations: keyed(StoredConfiguration),
    set: method(obj({ thing: McpAdapterSettingsId, patch: SettingsPatch })),
    upsertServer: method(obj({ thing: McpAdapterSettingsId, input: UpsertServerInput })),
    removeServer: method(obj({ thing: McpAdapterSettingsId, input: RemoveServerInput })),
    readSecrets: method(
      obj({ thing: McpAdapterSettingsId }),
      obj({
        snapshot: AdapterSettingsSnapshot,
        secrets: map(DecryptedServerSecrets),
        unavailable: arr(str()),
      }),
    ),
    clear: method(obj({ thing: McpAdapterSettingsId })),
  },
});

const WRITTEN: Applied = { kind: "written" };
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const SENSITIVE_PLAIN_HEADER_NAMES = new Set(["authorization", "proxy-authorization", "cookie"]);

interface SecretMetadata {
  readonly hasBearerToken: boolean;
  readonly secretHeaderNames: readonly string[];
  readonly secretEnvNames: readonly string[];
}

interface SecretPlan {
  readonly metadata: SecretMetadata;
  readonly action: "keep" | "clear" | "replace";
  readonly payload?: DecryptedServerSecrets;
}

class PerThingQueue {
  readonly #tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    const current = previous.then(fn, fn);
    const slot: { tail?: Promise<void> } = {};
    const settled = (async () => {
      try {
        await current;
      } catch {
        // Callers observe rejection through `current`; the queue tail only tracks completion.
      } finally {
        if (slot.tail !== undefined && this.#tails.get(key) === slot.tail) {
          this.#tails.delete(key);
        }
      }
    })();
    slot.tail = settled;
    this.#tails.set(key, settled);
    return current;
  }
}

function validateServerName(raw: string): string {
  const name = raw.trim();
  if (name === "" || CONTROL_CHARS.test(name)) {
    throw invalid("args", "Enter a valid MCP server name.");
  }
  return name;
}

function validateHttpUrl(raw: string): string {
  const url = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw invalid("args", "Enter a valid http:// or https:// MCP server URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw invalid("args", "MCP server URLs must use http:// or https://.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw invalid(
      "args",
      "Do not include credentials in the server URL. Use the Bearer token or secret header fields instead.",
    );
  }
  return url;
}

function validateCommand(raw: string): string {
  const command = raw.trim();
  if (command === "" || CONTROL_CHARS.test(command)) {
    throw invalid("args", "Enter a valid command for the stdio MCP server.");
  }
  return command;
}

function trimmedKeys(
  raw: Readonly<Record<string, string>> | undefined,
  caseInsensitive = false,
): Set<string> {
  const keys = new Set<string>();
  if (raw === undefined) {
    return keys;
  }
  for (const key of Object.keys(raw)) {
    const trimmed = key.trim();
    if (trimmed !== "") {
      keys.add(caseInsensitive ? trimmed.toLowerCase() : trimmed);
    }
  }
  return keys;
}

function deleteMatchingKey(
  record: Record<string, string>,
  target: string,
  caseInsensitive: boolean,
): void {
  if (!caseInsensitive) {
    delete record[target];
    return;
  }
  const needle = target.toLowerCase();
  for (const existingKey of Object.keys(record)) {
    if (existingKey.toLowerCase() === needle) {
      delete record[existingKey];
    }
  }
}

function sanitizeKeyValueMap(
  raw: Readonly<Record<string, string>> | undefined,
  label: string,
  excludeKeys?: ReadonlySet<string>,
  isHttpHeaders = false,
): Record<string, string> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = rawKey.trim();
    if (key === "" || CONTROL_CHARS.test(key) || (isHttpHeaders && !isValidHttpHeaderName(key))) {
      throw invalid("args", `Invalid ${label} name "${key}".`);
    }
    const normalized = isHttpHeaders ? key.toLowerCase() : key;
    if (isHttpHeaders && SENSITIVE_PLAIN_HEADER_NAMES.has(normalized)) {
      throw invalid(
        "args",
        `Do not put "${key}" in plain custom headers. Use the Bearer token or Secret headers fields instead.`,
      );
    }
    if (excludeKeys?.has(normalized) === true) {
      continue;
    }
    if (isHttpHeaders) {
      deleteMatchingKey(result, key, true);
    }
    result[key] = value;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function hasAnySecret(payload: DecryptedServerSecrets): boolean {
  return (
    (payload.bearerToken !== undefined && payload.bearerToken !== "") ||
    (payload.headers !== undefined && Object.keys(payload.headers).length > 0) ||
    (payload.env !== undefined && Object.keys(payload.env).length > 0)
  );
}

function isDecryptedServerSecrets(value: unknown): value is DecryptedServerSecrets {
  return checkValue(DecryptedServerSecrets, value) === undefined;
}

function decodeSecretPayload(bytes: Uint8Array): DecryptedServerSecrets {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!isDecryptedServerSecrets(parsed)) {
    return {};
  }
  return parsed;
}

function metadataOfServer(server: PublicMcpServer | undefined): SecretMetadata {
  if (server === undefined) {
    return { hasBearerToken: false, secretHeaderNames: [], secretEnvNames: [] };
  }
  if (server.kind === "http") {
    return {
      hasBearerToken: server.hasBearerToken,
      secretHeaderNames: server.secretHeaderNames,
      secretEnvNames: [],
    };
  }
  return {
    hasBearerToken: false,
    secretHeaderNames: [],
    secretEnvNames: server.secretEnvNames,
  };
}

function metadataOfPayload(payload: DecryptedServerSecrets): SecretMetadata {
  return {
    hasBearerToken: payload.bearerToken !== undefined && payload.bearerToken !== "",
    secretHeaderNames: Object.keys(payload.headers ?? {}).sort((a, b) => a.localeCompare(b)),
    secretEnvNames: Object.keys(payload.env ?? {}).sort((a, b) => a.localeCompare(b)),
  };
}

function hasHttpSecretMutation(
  existing: PublicMcpServer | undefined,
  server: UpsertHttpServer,
): boolean {
  if (
    (server.bearerToken !== undefined && server.bearerToken !== "") ||
    server.clearBearerToken === true ||
    Object.keys(server.secretHeaders ?? {}).length > 0 ||
    (server.removeSecretHeaders?.length ?? 0) > 0
  ) {
    return true;
  }
  if (existing !== undefined && existing.kind !== "http") {
    return existing.secretEnvNames.length > 0;
  }
  if (existing?.kind === "http" && existing.secretHeaderNames.length > 0) {
    const plainKeys = trimmedKeys(server.headers, true);
    return existing.secretHeaderNames.some((key) => plainKeys.has(key.toLowerCase()));
  }
  return false;
}

function hasStdioSecretMutation(
  existing: PublicMcpServer | undefined,
  server: UpsertStdioServer,
): boolean {
  if (Object.keys(server.secretEnv ?? {}).length > 0 || (server.removeSecretEnv?.length ?? 0) > 0) {
    return true;
  }
  if (existing !== undefined && existing.kind !== "stdio") {
    return existing.hasBearerToken || existing.secretHeaderNames.length > 0;
  }
  if (existing?.kind === "stdio" && existing.secretEnvNames.length > 0) {
    const plainKeys = trimmedKeys(server.env);
    return existing.secretEnvNames.some((key) => plainKeys.has(key));
  }
  return false;
}

function hasSecretMutation(
  existing: PublicMcpServer | undefined,
  server: UpsertMcpServer,
): boolean {
  return server.kind === "http"
    ? hasHttpSecretMutation(existing, server)
    : hasStdioSecretMutation(existing, server);
}

/** Whether updating this server must preserve any already-stored secret values from Pi Secrets. */
function preservesAnyExistingSecret(
  existing: PublicMcpServer | undefined,
  server: UpsertMcpServer,
): boolean {
  if (existing === undefined || existing.kind !== server.kind) {
    return false;
  }
  if (server.kind === "http" && existing.kind === "http") {
    const keepsBearer =
      existing.hasBearerToken &&
      server.clearBearerToken !== true &&
      (server.bearerToken === undefined || server.bearerToken === "");
    const removed = new Set(
      (server.removeSecretHeaders ?? []).map((key) => key.trim().toLowerCase()),
    );
    const replaced = trimmedKeys(server.secretHeaders, true);
    const demoted = trimmedKeys(server.headers, true);
    const keepsHeader = existing.secretHeaderNames.some((key) => {
      const lower = key.toLowerCase();
      return !removed.has(lower) && !replaced.has(lower) && !demoted.has(lower);
    });
    return keepsBearer || keepsHeader;
  }
  if (server.kind === "stdio" && existing.kind === "stdio") {
    const removed = new Set((server.removeSecretEnv ?? []).map((key) => key.trim()));
    const replaced = trimmedKeys(server.secretEnv);
    const demoted = trimmedKeys(server.env);
    return existing.secretEnvNames.some(
      (key) => !removed.has(key) && !replaced.has(key) && !demoted.has(key),
    );
  }
  return false;
}

async function readSecretForMerge(
  secrets: Reference<typeof Secrets>,
  thing: McpAdapterSettingsId,
  token: string,
  ctx: Context,
): Promise<DecryptedServerSecrets> {
  try {
    return await withSecret(secrets, { thing, token }, decodeSecretPayload, ctx);
  } catch (error) {
    if (valueUnavailable(error)) {
      throw new Error(
        "Existing server secrets could not be decrypted from Pi Secrets. Clear or re-enter all stored credentials for this server before saving.",
        { cause: error },
      );
    }
    throw error;
  }
}

async function readSecretForWorker(
  secrets: Reference<typeof Secrets>,
  thing: McpAdapterSettingsId,
  token: string,
  ctx: Context,
): Promise<
  | { readonly ok: true; readonly payload: DecryptedServerSecrets }
  | { readonly ok: false; readonly unavailable: true }
> {
  try {
    return {
      ok: true,
      payload: await withSecret(secrets, { thing, token }, decodeSecretPayload, ctx),
    };
  } catch (error) {
    if (valueUnavailable(error)) {
      return { ok: false, unavailable: true };
    }
    throw error;
  }
}

async function putSecretPayload(
  secrets: Reference<typeof Secrets>,
  thing: McpAdapterSettingsId,
  payload: DecryptedServerSecrets,
  ctx: Context,
): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  try {
    return await secrets.put({ thing, value: bytes }, ctx);
  } finally {
    bytes.fill(0);
  }
}

function mergeSecretRecord(input: {
  readonly existing: Readonly<Record<string, string>> | undefined;
  readonly updates: Readonly<Record<string, string>> | undefined;
  readonly removals: readonly string[] | undefined;
  readonly plainKeys: ReadonlySet<string>;
  readonly label: string;
  readonly caseInsensitive: boolean;
}): Record<string, string> | undefined {
  const next: Record<string, string> = { ...input.existing };
  for (const rawName of input.removals ?? []) {
    deleteMatchingKey(next, rawName.trim(), input.caseInsensitive);
  }
  for (const plainKey of input.plainKeys) {
    deleteMatchingKey(next, plainKey, input.caseInsensitive);
  }
  if (input.updates !== undefined) {
    for (const [rawKey, value] of Object.entries(input.updates)) {
      const key = rawKey.trim();
      const invalidHeader = input.label === "header" && !isValidHttpHeaderName(key);
      if (key === "" || CONTROL_CHARS.test(key) || invalidHeader) {
        throw invalid("args", `Invalid secret ${input.label} name.`);
      }
      if (value === "") {
        throw invalid("args", `Enter a value for secret ${input.label} "${key}".`);
      }
      deleteMatchingKey(next, key, input.caseInsensitive);
      next[key] = value;
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function mergeHttpSecrets(
  existing: DecryptedServerSecrets,
  server: UpsertHttpServer,
): DecryptedServerSecrets {
  let bearerToken = existing.bearerToken;
  if (server.clearBearerToken === true) {
    bearerToken = undefined;
  } else if (server.bearerToken !== undefined && server.bearerToken !== "") {
    bearerToken = server.bearerToken;
  }
  const plainKeys = trimmedKeys(server.headers, true);
  for (const key of trimmedKeys(server.secretHeaders, true)) {
    plainKeys.delete(key);
  }
  const headers = mergeSecretRecord({
    existing: existing.headers,
    updates: server.secretHeaders,
    removals: server.removeSecretHeaders,
    plainKeys,
    label: "header",
    caseInsensitive: true,
  });
  return {
    ...(bearerToken !== undefined && bearerToken !== "" ? { bearerToken } : {}),
    ...(headers !== undefined ? { headers } : {}),
  };
}

function mergeStdioSecrets(
  existing: DecryptedServerSecrets,
  server: UpsertStdioServer,
): DecryptedServerSecrets {
  const plainKeys = trimmedKeys(server.env);
  for (const key of trimmedKeys(server.secretEnv)) {
    plainKeys.delete(key);
  }
  const env = mergeSecretRecord({
    existing: existing.env,
    updates: server.secretEnv,
    removals: server.removeSecretEnv,
    plainKeys,
    label: "environment variable",
    caseInsensitive: false,
  });
  return env !== undefined ? { env } : {};
}

async function planServerSecrets(input: {
  readonly ctx: Context & SecretsGetter;
  readonly thing: McpAdapterSettingsId;
  readonly existingServer: PublicMcpServer | undefined;
  readonly existingToken: string | undefined;
  readonly server: UpsertMcpServer;
}): Promise<SecretPlan> {
  const { ctx, thing, existingServer, existingToken, server } = input;
  if (!hasSecretMutation(existingServer, server)) {
    return { metadata: metadataOfServer(existingServer), action: "keep" };
  }
  let existingPayload: DecryptedServerSecrets = {};
  if (existingToken !== undefined && preservesAnyExistingSecret(existingServer, server)) {
    const secretStore = await ctx.get(Secrets, {});
    existingPayload = await readSecretForMerge(secretStore, thing, existingToken, ctx);
  }
  const nextPayload =
    server.kind === "http"
      ? mergeHttpSecrets(existingPayload, server)
      : mergeStdioSecrets(existingPayload, server);
  if (!hasAnySecret(nextPayload)) {
    return { metadata: metadataOfPayload(nextPayload), action: "clear" };
  }
  return { metadata: metadataOfPayload(nextPayload), action: "replace", payload: nextPayload };
}

function commonFieldsOf(
  server: UpsertMcpServer,
): Pick<
  PublicMcpServer,
  | "description"
  | "lifecycle"
  | "disabled"
  | "directTools"
  | "exposeResources"
  | "exposeSkills"
  | "toolPrefix"
  | "idleTimeout"
  | "requestTimeoutMs"
  | "protocolVersion"
> {
  const description = server.description?.trim();
  return {
    ...(description !== undefined && description !== "" ? { description } : {}),
    ...(server.lifecycle !== undefined ? { lifecycle: server.lifecycle } : {}),
    ...(server.disabled !== undefined ? { disabled: server.disabled } : {}),
    ...(server.directTools !== undefined ? { directTools: server.directTools } : {}),
    ...(server.exposeResources !== undefined ? { exposeResources: server.exposeResources } : {}),
    ...(server.exposeSkills !== undefined ? { exposeSkills: server.exposeSkills } : {}),
    ...(server.toolPrefix !== undefined ? { toolPrefix: server.toolPrefix } : {}),
    ...(server.idleTimeout !== undefined ? { idleTimeout: server.idleTimeout } : {}),
    ...(server.requestTimeoutMs !== undefined ? { requestTimeoutMs: server.requestTimeoutMs } : {}),
    ...(server.protocolVersion !== undefined ? { protocolVersion: server.protocolVersion } : {}),
  };
}

function buildPublicServer(server: UpsertMcpServer, metadata: SecretMetadata): PublicMcpServer {
  const common = commonFieldsOf(server);
  if (server.kind === "http") {
    const url = validateHttpUrl(server.url);
    const headers = sanitizeKeyValueMap(
      server.headers,
      "header",
      new Set(metadata.secretHeaderNames.map((name) => name.toLowerCase())),
      true,
    );
    return {
      kind: "http",
      url,
      ...(server.auth !== undefined ? { auth: server.auth } : {}),
      ...(headers !== undefined ? { headers } : {}),
      hasBearerToken: metadata.hasBearerToken,
      secretHeaderNames: [...metadata.secretHeaderNames],
      ...common,
    };
  }
  const command = validateCommand(server.command);
  const cwd = server.cwd?.trim();
  const env = sanitizeKeyValueMap(
    server.env,
    "environment variable",
    new Set(metadata.secretEnvNames),
  );
  return {
    kind: "stdio",
    command,
    args: [...server.args],
    ...(cwd !== undefined && cwd !== "" ? { cwd } : {}),
    ...(env !== undefined ? { env } : {}),
    secretEnvNames: [...metadata.secretEnvNames],
    ...common,
  };
}

function assertServerTargetName(
  servers: Readonly<Record<string, PublicMcpServer>>,
  name: string,
  previousName: string | undefined,
): void {
  if (previousName === undefined) {
    if (Object.hasOwn(servers, name)) {
      throw invalid("args", `An MCP server named "${name}" already exists.`);
    }
    return;
  }
  if (!Object.hasOwn(servers, previousName)) {
    throw invalid("args", `MCP server "${previousName}" no longer exists.`);
  }
  if (previousName !== name && Object.hasOwn(servers, name)) {
    throw invalid("args", `An MCP server named "${name}" already exists.`);
  }
}

function applySecretTokenTransition(input: {
  readonly refDraft: Static<typeof StoredSecretRefs>;
  readonly configDraft: Static<typeof StoredConfiguration>;
  readonly name: string;
  readonly previousName: string | undefined;
  readonly action: SecretPlan["action"];
  readonly newToken: string | undefined;
}): void {
  const { refDraft, configDraft, name, previousName, action, newToken } = input;
  const oldToken = previousName !== undefined ? refDraft.tokens[previousName] : undefined;
  if (previousName !== undefined && previousName !== name) {
    delete refDraft.tokens[previousName];
  }
  if (action === "replace" && newToken !== undefined) {
    if (oldToken !== undefined) {
      refDraft.retired.push(oldToken);
    }
    refDraft.tokens[name] = newToken;
    configDraft.secretsRevision = uuidv7();
    return;
  }
  if (action === "clear") {
    if (oldToken !== undefined) {
      refDraft.retired.push(oldToken);
      delete refDraft.tokens[name];
      configDraft.secretsRevision = uuidv7();
    }
    return;
  }
  if (oldToken !== undefined) {
    refDraft.tokens[name] = oldToken;
    if (previousName !== undefined && previousName !== name) {
      configDraft.secretsRevision = uuidv7();
    }
  }
}

async function cleanupRetiredSecrets(
  ctx: SecretsGetter,
  secretRefs: {
    readonly get: (
      key: string,
      context: Context,
    ) => Promise<Static<typeof StoredSecretRefs> | undefined>;
    readonly change: (
      key: string,
      fn: (draft: Static<typeof StoredSecretRefs>) => void,
      context: Context,
    ) => Promise<unknown>;
  },
  thing: McpAdapterSettingsId,
): Promise<void> {
  const stored = await secretRefs.get(thing, BACKGROUND_CONTEXT);
  if (stored === undefined || stored.retired.length === 0) {
    return;
  }
  let secrets: Reference<typeof Secrets>;
  try {
    secrets = await ctx.get(Secrets, {});
  } catch {
    return;
  }
  const removed: string[] = [];
  for (const token of stored.retired) {
    try {
      await secrets.remove({ thing, token }, BACKGROUND_CONTEXT);
      removed.push(token);
    } catch (error) {
      if (valueUnavailable(error)) {
        removed.push(token);
      } else {
        reportError("MCP adapter secret cleanup", error, BACKGROUND_CONTEXT);
      }
    }
  }
  if (removed.length > 0) {
    await secretRefs.change(
      thing,
      (draft) => {
        draft.retired = draft.retired.filter((token) => !removed.includes(token));
      },
      BACKGROUND_CONTEXT,
    );
  }
}

async function removeUncommittedToken(
  ctx: SecretsGetter,
  thing: McpAdapterSettingsId,
  token: string,
): Promise<void> {
  const secretStore = await ctx.get(Secrets, {}).catch(() => undefined);
  await secretStore?.remove({ thing, token }, BACKGROUND_CONTEXT).catch(() => {
    // Best-effort cleanup of an uncommitted secret token.
  });
}

function filterActiveServerSecrets(
  server: PublicMcpServer,
  payload: DecryptedServerSecrets,
): DecryptedServerSecrets {
  if (server.kind === "stdio") {
    return payload.env !== undefined ? { env: payload.env } : {};
  }
  return {
    ...(serverUsesBearerToken(server) && payload.bearerToken !== undefined
      ? { bearerToken: payload.bearerToken }
      : {}),
    ...(payload.headers !== undefined ? { headers: payload.headers } : {}),
  };
}

async function resolveWorkerSecrets(input: {
  readonly ctx: Context & SecretsGetter;
  readonly thing: McpAdapterSettingsId;
  readonly servers: Readonly<Record<string, PublicMcpServer>>;
  readonly tokens: Readonly<Record<string, string>>;
}): Promise<{
  readonly secrets: Record<string, DecryptedServerSecrets>;
  readonly unavailable: string[];
}> {
  const activeEntries = Object.entries(input.servers).filter(([, server]) =>
    serverNeedsActiveSecrets(server),
  );
  if (activeEntries.length === 0) {
    return { secrets: {}, unavailable: [] };
  }
  const secretStore = await input.ctx.get(Secrets, {});
  const secrets: Record<string, DecryptedServerSecrets> = {};
  const unavailable: string[] = [];
  for (const [serverName, server] of activeEntries) {
    const token = input.tokens[serverName];
    if (token === undefined) {
      unavailable.push(serverName);
      continue;
    }
    const outcome = await readSecretForWorker(secretStore, input.thing, token, input.ctx);
    if (!outcome.ok) {
      unavailable.push(serverName);
      continue;
    }
    const active = filterActiveServerSecrets(server, outcome.payload);
    if (hasAnySecret(active)) {
      secrets[serverName] = active;
    }
  }
  return { secrets, unavailable };
}

function clonePublicServer(server: PublicMcpServer): PublicMcpServer {
  if (server.kind === "http") {
    return {
      ...server,
      ...(server.headers !== undefined ? { headers: { ...server.headers } } : {}),
      secretHeaderNames: [...server.secretHeaderNames],
    };
  }
  return {
    ...server,
    args: [...server.args],
    ...(server.env !== undefined ? { env: { ...server.env } } : {}),
    secretEnvNames: [...server.secretEnvNames],
  };
}

function clonePublicServers(
  servers: Readonly<Record<string, PublicMcpServer>>,
): Record<string, PublicMcpServer> {
  const result: Record<string, PublicMcpServer> = {};
  for (const [name, server] of Object.entries(servers)) {
    result[name] = clonePublicServer(server);
  }
  return result;
}

export function serveAdapterSettings(host: RoamServerHost): void {
  host.serve(SettingsStore, (_params, self) => {
    const configurations = self.document(Configurations);
    const secretRefs = self.document(SecretRefs);
    const policy = policySnapshot(self);
    const queue = new PerThingQueue();

    return {
      configurations,
      set: ({ thing, patch }, ctx) =>
        self.tx(async (tx) => {
          const draft = await tx.draft(configurations, thing);
          const next = { ...draft.value, ...patch };
          const edits = SETTING_FIELD_NAMES.map((field) => ({
            field,
            from: draft.value[field],
            to: next[field],
          }));
          tx.check(() => checkLocks(policy, McpAdapterSettingsKind.name, thing, edits, ctx));
          draft.value = next;
          return null;
        }, ctx),

      upsertServer: ({ thing, input }, ctx) =>
        queue.run(thing, async () => {
          const name = validateServerName(input.name);
          const previousName =
            input.previousName !== undefined ? validateServerName(input.previousName) : undefined;
          const currentConfig = await configurations.get(thing, ctx);
          const existingServers = currentConfig?.servers ?? {};
          assertServerTargetName(existingServers, name, previousName);

          const existingServer =
            previousName !== undefined ? existingServers[previousName] : undefined;
          const existingToken =
            previousName !== undefined
              ? (await secretRefs.get(thing, ctx))?.tokens[previousName]
              : undefined;

          const plan = await planServerSecrets({
            ctx,
            thing,
            existingServer,
            existingToken,
            server: input.server,
          });
          const publicServer = buildPublicServer(input.server, plan.metadata);

          let newToken: string | undefined;
          if (plan.action === "replace" && plan.payload !== undefined) {
            const secretStore = await ctx.get(Secrets, {});
            newToken = await putSecretPayload(secretStore, thing, plan.payload, ctx);
          }

          try {
            await self.tx(async (tx) => {
              const configDraft = await tx.draft(configurations, thing);
              const refDraft = await tx.draft(secretRefs, thing);
              assertServerTargetName(configDraft.servers, name, previousName);
              const fromServers = clonePublicServers(configDraft.servers);
              const nextServers: Record<string, PublicMcpServer> = { ...fromServers };
              if (previousName !== undefined && previousName !== name) {
                delete nextServers[previousName];
              }
              nextServers[name] = publicServer;
              tx.check(() =>
                checkLocks(
                  policy,
                  McpAdapterSettingsKind.name,
                  thing,
                  [{ field: "servers", from: fromServers, to: nextServers }],
                  ctx,
                ),
              );
              configDraft.servers = nextServers;
              applySecretTokenTransition({
                refDraft,
                configDraft,
                name,
                previousName,
                action: plan.action,
                newToken,
              });
              return null;
            }, ctx);
          } catch (error) {
            if (newToken !== undefined) {
              await removeUncommittedToken(ctx, thing, newToken);
            }
            throw error;
          }

          await cleanupRetiredSecrets(ctx, secretRefs, thing);
          return null;
        }),

      removeServer: ({ thing, input }, ctx) =>
        queue.run(thing, async () => {
          const name = validateServerName(input.name);
          await self.tx(async (tx) => {
            const configDraft = await tx.draft(configurations, thing);
            const refDraft = await tx.draft(secretRefs, thing);
            if (!Object.hasOwn(configDraft.servers, name)) {
              return null;
            }
            const fromServers = clonePublicServers(configDraft.servers);
            const nextServers: Record<string, PublicMcpServer> = { ...fromServers };
            delete nextServers[name];
            tx.check(() =>
              checkLocks(
                policy,
                McpAdapterSettingsKind.name,
                thing,
                [{ field: "servers", from: fromServers, to: nextServers }],
                ctx,
              ),
            );
            configDraft.servers = nextServers;
            const oldToken = refDraft.tokens[name];
            if (oldToken !== undefined) {
              refDraft.retired.push(oldToken);
              delete refDraft.tokens[name];
              configDraft.secretsRevision = uuidv7();
            }
            return null;
          }, ctx);
          await cleanupRetiredSecrets(ctx, secretRefs, thing);
          return null;
        }),

      readSecrets: async ({ thing }, ctx) => {
        const atomic = await self.tx(async (tx) => {
          const configDraft = await tx.draft(configurations, thing);
          const refDraft = await tx.draft(secretRefs, thing);
          return {
            snapshot: {
              values: { ...configDraft.value },
              servers: clonePublicServers(configDraft.servers),
              secretsRevision: configDraft.secretsRevision,
            },
            tokens: { ...refDraft.tokens },
          };
        }, ctx);
        const { secrets, unavailable } = await resolveWorkerSecrets({
          ctx,
          thing,
          servers: atomic.snapshot.servers,
          tokens: atomic.tokens,
        });
        return { snapshot: atomic.snapshot, secrets, unavailable };
      },

      clear: async ({ thing }, ctx) => {
        await configurations.retire(thing, ctx);
        await secretRefs.retire(thing, ctx);
        return null;
      },
    };
  });

  host.serve(
    McpAdapterServerSecrets,
    ({ session }, principal, _admitted, self) => {
      const store = self.get(SettingsStore, {});
      const caller = callerOfPrincipal(principal);
      const answers = givesTo(self, session, caller);
      return {
        read: async ({ thing }, ctx) => {
          const given = answers.value;
          const canRead = Object.hasOwn(given, thing)
            ? given[thing]?.ticks.includes("read") === true
            : false;
          if (!canRead) {
            throw forbidden("This session cannot read these MCP adapter settings.");
          }
          return store.readSecrets({ thing }, ctx);
        },
      };
    },
    {
      admit: ({ session }, principal) =>
        constant(
          principal.kind === "worker" && principal.session === session
            ? allow({})
            : deny("Only the session's worker can read its MCP server secrets."),
        ),
    },
  );

  thingServer(host, McpAdapterSettingsKind, {
    implement: ({ thing, self }) => {
      const store = self.get(SettingsStore, {});
      const stored = store.configurations.at(thing);
      function field<K extends keyof typeof settingFields>(key: K) {
        return self.derive([stored], ([{ value }]) => value[key]);
      }
      return {
        includeNativePi: () => field("includeNativePi"),
        hostConfigDiscovery: () => field("hostConfigDiscovery"),
        toolPrefix: () => field("toolPrefix"),
        disableProxyTool: () => field("disableProxyTool"),
        directTools: () => field("directTools"),
        freezeDirectTools: () => field("freezeDirectTools"),
        exposeResources: () => field("exposeResources"),
        exposeSkills: () => field("exposeSkills"),
        autoAuth: () => field("autoAuth"),
        traceEnabled: () => field("traceEnabled"),
        idleTimeout: () => field("idleTimeout"),
        requestTimeoutMs: () => field("requestTimeoutMs"),
        servers: () => self.derive([stored], ([{ servers }]) => servers),
        secretsRevision: () => self.derive([stored], ([{ secretsRevision }]) => secretsRevision),
        configure: (patch, ctx) => store.set({ thing, patch }, ctx),
        upsertServer: (input, ctx) => store.upsertServer({ thing, input }, ctx),
        removeServer: (input, ctx) => store.removeServer({ thing, input }, ctx),
      };
    },
    making: async ({ thing, input }, ctx) => {
      if (Object.keys(input).length === 0) {
        return;
      }
      await (await ctx.get(SettingsStore, {})).set({ thing, patch: input }, ctx);
    },
    deleted: async (thing, ctx) => {
      await (await ctx.get(SettingsStore, {})).clear({ thing }, ctx);
    },
    policy: {
      value: {
        fields: settingFields,
        read: async (thing, ctx) =>
          (await (await ctx.get(SettingsStore, {})).configurations.get(thing, ctx))?.value ??
          DEFAULT_SETTINGS_VALUES,
        apply: async (thing, patch, ctx) => {
          const validPatch: Record<string, unknown> = {};
          for (const key of SETTING_FIELD_NAMES) {
            if (Object.hasOwn(patch, key)) {
              validPatch[key] = patch[key];
            }
          }
          if (checkValue(SettingsPatch, validPatch) !== undefined) {
            throw invalid("args", "Invalid MCP adapter settings policy patch.");
          }
          await (await ctx.get(SettingsStore, {})).set({ thing, patch: validPatch }, ctx);
          return Object.fromEntries(Object.keys(patch).map((field) => [field, WRITTEN]));
        },
      },
      lock: { withholds: ["edit"] },
    },
  });
}
