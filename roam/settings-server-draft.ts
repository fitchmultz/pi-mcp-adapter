import {
  formatCommandArgs,
  hasControlCharacters,
  httpUrlOrigin,
  IDLE_TIMEOUT_RANGE,
  isTimeoutInRange,
  isValidBearerToken,
  isValidSecretValue,
  isValidSettingEntryName,
  parseCommandArgs,
  type PROTOCOL_VERSIONS,
  type PublicMcpServer,
  REQUEST_TIMEOUT_RANGE,
  type SERVER_LIFECYCLES,
  type ServerAuthMode,
  setOwnRecordValue,
  type TOOL_PREFIXES,
  type UpsertHttpServer,
  type UpsertServerInput,
  type UpsertStdioServer,
} from "./settings-contract.ts";

export type TriChoice = "default" | "on" | "off";
export type AuthChoice = "auto" | "oauth" | "bearer" | "none";
export type LifecycleChoice = "default" | (typeof SERVER_LIFECYCLES)[number];
export type ProtocolChoice = "default" | (typeof PROTOCOL_VERSIONS)[number];
export type PrefixChoice = "default" | (typeof TOOL_PREFIXES)[number];

export interface KeyValueDraft {
  readonly id: number;
  readonly key: string;
  readonly value: string;
}

export interface ServerDraft {
  readonly name: string;
  readonly kind: "http" | "stdio";
  readonly url: string;
  readonly existingOrigin?: string | undefined;
  readonly auth: AuthChoice;
  readonly hasStoredBearerToken: boolean;
  readonly bearerToken: string;
  readonly clearBearerToken: boolean;
  readonly headers: readonly KeyValueDraft[];
  readonly removedSecretHeaders: readonly string[];
  readonly newSecretHeaders: readonly KeyValueDraft[];
  readonly command: string;
  readonly argsText: string;
  readonly cwd: string;
  readonly env: readonly KeyValueDraft[];
  readonly removedSecretEnv: readonly string[];
  readonly newSecretEnv: readonly KeyValueDraft[];
  readonly description: string;
  readonly lifecycle: LifecycleChoice;
  readonly protocolVersion: ProtocolChoice;
  readonly directTools: TriChoice;
  readonly exposeResources: TriChoice;
  readonly exposeSkills: TriChoice;
  readonly toolPrefix: PrefixChoice;
  readonly idleTimeout?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly disabled: boolean;
}

export type ValidationErrorKey =
  | "invalidServerName"
  | "invalidServerUrl"
  | "invalidDynamicOriginWithSecrets"
  | "invalidBearerToken"
  | "invalidServerCommand"
  | "invalidServerArgs"
  | "invalidHeaderName"
  | "invalidHeaderValue"
  | "invalidEnvName"
  | "duplicateHeaderName"
  | "duplicateEnvName"
  | "invalidSecretEntry"
  | "invalidIdleTimeout"
  | "invalidRequestTimeout";

function toTriChoice(value: boolean | undefined): TriChoice {
  if (value === true) {
    return "on";
  }
  return value === false ? "off" : "default";
}

function fromTriChoice(choice: TriChoice): boolean | undefined {
  if (choice === "on") {
    return true;
  }
  return choice === "off" ? false : undefined;
}

function initialAuthChoice(existing: PublicMcpServer): AuthChoice {
  if (existing.kind !== "http") {
    return "auto";
  }
  if (existing.auth === false) {
    return "none";
  }
  if (existing.auth !== undefined) {
    return existing.auth;
  }
  return existing.hasBearerToken ? "bearer" : "auto";
}

function fromAuthChoice(choice: AuthChoice): ServerAuthMode {
  if (choice === "none") {
    return false;
  }
  return choice;
}

function recordToDrafts(
  record: Readonly<Record<string, string>> | undefined,
  nextId: () => number,
): KeyValueDraft[] {
  if (record === undefined) {
    return [];
  }
  return Object.entries(record)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => ({ id: nextId(), key, value }));
}

function emptyDraft(): ServerDraft {
  return {
    name: "",
    kind: "http",
    url: "",
    auth: "auto",
    hasStoredBearerToken: false,
    bearerToken: "",
    clearBearerToken: false,
    headers: [],
    removedSecretHeaders: [],
    newSecretHeaders: [],
    command: "",
    argsText: "",
    cwd: "",
    env: [],
    removedSecretEnv: [],
    newSecretEnv: [],
    description: "",
    lifecycle: "default",
    protocolVersion: "default",
    directTools: "default",
    exposeResources: "default",
    exposeSkills: "default",
    toolPrefix: "default",
    disabled: false,
  };
}

export function initialServerDraft(
  existingName: string | undefined,
  existing: PublicMcpServer | undefined,
  nextId: () => number,
): ServerDraft {
  if (existing === undefined) {
    return emptyDraft();
  }
  const base = emptyDraft();
  const transportFields =
    existing.kind === "http"
      ? {
          kind: "http" as const,
          url: existing.url,
          existingOrigin: httpUrlOrigin(existing.url),
          auth: initialAuthChoice(existing),
          hasStoredBearerToken: existing.hasBearerToken,
          headers: recordToDrafts(existing.headers, nextId),
        }
      : {
          kind: "stdio" as const,
          command: existing.command,
          argsText: formatCommandArgs(existing.args),
          cwd: existing.cwd ?? "",
          env: recordToDrafts(existing.env, nextId),
        };
  return {
    ...base,
    ...transportFields,
    name: existingName ?? "",
    description: existing.description ?? "",
    lifecycle: existing.lifecycle ?? "default",
    protocolVersion: existing.protocolVersion ?? "default",
    directTools: toTriChoice(existing.directTools),
    exposeResources: toTriChoice(existing.exposeResources),
    exposeSkills: toTriChoice(existing.exposeSkills),
    toolPrefix: existing.toolPrefix ?? "default",
    idleTimeout: existing.idleTimeout,
    requestTimeoutMs: existing.requestTimeoutMs,
    disabled: existing.disabled === true,
  };
}

function collectEntries(
  rows: readonly KeyValueDraft[],
  headers: boolean,
  secret: boolean,
):
  | { readonly ok: true; readonly values: Record<string, string> }
  | { readonly ok: false; readonly errorKey: ValidationErrorKey } {
  const values: Record<string, string> = {};
  const seen = new Set<string>();
  const invalidName = headers ? "invalidHeaderName" : "invalidEnvName";
  for (const row of rows) {
    const key = row.key.trim();
    if (key === "" && row.value === "") {
      continue;
    }
    if (!isValidSettingEntryName(row.key, headers)) {
      return { ok: false, errorKey: secret ? "invalidSecretEntry" : invalidName };
    }
    if (headers && hasControlCharacters(row.value)) {
      return { ok: false, errorKey: "invalidHeaderValue" };
    }
    if (secret && !isValidSecretValue(row.value)) {
      return { ok: false, errorKey: "invalidSecretEntry" };
    }
    const normalized = headers ? key.toLowerCase() : key;
    if (seen.has(normalized)) {
      return { ok: false, errorKey: headers ? "duplicateHeaderName" : "duplicateEnvName" };
    }
    seen.add(normalized);
    setOwnRecordValue(values, key, row.value);
  }
  return { ok: true, values };
}

function buildCommonOptions(draft: ServerDraft) {
  const description = draft.description.trim();
  const directTools = fromTriChoice(draft.directTools);
  const exposeResources = fromTriChoice(draft.exposeResources);
  const exposeSkills = fromTriChoice(draft.exposeSkills);
  return {
    ...(description !== "" ? { description } : {}),
    ...(draft.lifecycle !== "default" ? { lifecycle: draft.lifecycle } : {}),
    ...(draft.protocolVersion !== "default" ? { protocolVersion: draft.protocolVersion } : {}),
    ...(directTools !== undefined ? { directTools } : {}),
    ...(exposeResources !== undefined ? { exposeResources } : {}),
    ...(exposeSkills !== undefined ? { exposeSkills } : {}),
    ...(draft.toolPrefix !== "default" ? { toolPrefix: draft.toolPrefix } : {}),
    ...(draft.idleTimeout !== undefined ? { idleTimeout: draft.idleTimeout } : {}),
    ...(draft.requestTimeoutMs !== undefined ? { requestTimeoutMs: draft.requestTimeoutMs } : {}),
    ...(draft.disabled ? { disabled: true } : {}),
  };
}

export function isOriginChanged(draft: ServerDraft): boolean {
  if (draft.kind !== "http" || draft.existingOrigin === undefined) {
    return false;
  }
  return httpUrlOrigin(draft.url) !== draft.existingOrigin;
}

function buildBearerFields(draft: ServerDraft):
  | {
      readonly ok: true;
      readonly fields: Pick<UpsertHttpServer, "bearerToken" | "clearBearerToken">;
    }
  | { readonly ok: false; readonly errorKey: ValidationErrorKey } {
  const originChanged = isOriginChanged(draft);
  if (draft.auth !== "bearer") {
    return {
      ok: true,
      fields:
        !originChanged && draft.hasStoredBearerToken && draft.clearBearerToken
          ? { clearBearerToken: true }
          : {},
    };
  }
  const hasNewBearerToken = draft.bearerToken !== "";
  if (hasNewBearerToken && !isValidBearerToken(draft.bearerToken)) {
    return { ok: false, errorKey: "invalidBearerToken" };
  }
  if (hasNewBearerToken) {
    return { ok: true, fields: { bearerToken: draft.bearerToken } };
  }
  if (originChanged || !draft.hasStoredBearerToken || draft.clearBearerToken) {
    return { ok: false, errorKey: "invalidBearerToken" };
  }
  return { ok: true, fields: {} };
}

function willStoreHttpSecrets(
  draft: ServerDraft,
  bearerFields: Pick<UpsertHttpServer, "bearerToken" | "clearBearerToken">,
  secretHeaders: Readonly<Record<string, string>>,
): boolean {
  if (bearerFields.bearerToken !== undefined || Object.keys(secretHeaders).length > 0) {
    return true;
  }
  return !isOriginChanged(draft) && draft.hasStoredBearerToken && !draft.clearBearerToken;
}

function buildHttpUpsert(
  draft: ServerDraft,
):
  | { readonly ok: true; readonly server: UpsertHttpServer }
  | { readonly ok: false; readonly errorKey: ValidationErrorKey } {
  const url = draft.url.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, errorKey: "invalidServerUrl" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, errorKey: "invalidServerUrl" };
  }
  const headers = collectEntries(draft.headers, true, false);
  if (!headers.ok) {
    return headers;
  }
  const secretHeaders = collectEntries(draft.newSecretHeaders, true, true);
  if (!secretHeaders.ok) {
    return secretHeaders;
  }
  const bearer = buildBearerFields(draft);
  if (!bearer.ok) {
    return bearer;
  }
  if (
    willStoreHttpSecrets(draft, bearer.fields, secretHeaders.values) &&
    httpUrlOrigin(url) === undefined
  ) {
    return { ok: false, errorKey: "invalidDynamicOriginWithSecrets" };
  }
  return {
    ok: true,
    server: {
      kind: "http",
      url,
      auth: fromAuthChoice(draft.auth),
      ...(Object.keys(headers.values).length > 0 ? { headers: headers.values } : {}),
      ...bearer.fields,
      ...(Object.keys(secretHeaders.values).length > 0
        ? { secretHeaders: secretHeaders.values }
        : {}),
      ...(draft.removedSecretHeaders.length > 0
        ? { removeSecretHeaders: [...draft.removedSecretHeaders] }
        : {}),
      ...buildCommonOptions(draft),
    },
  };
}

function buildStdioUpsert(
  draft: ServerDraft,
):
  | { readonly ok: true; readonly server: UpsertStdioServer }
  | { readonly ok: false; readonly errorKey: ValidationErrorKey } {
  const command = draft.command.trim();
  if (command === "") {
    return { ok: false, errorKey: "invalidServerCommand" };
  }
  const args = parseCommandArgs(draft.argsText);
  if (args === undefined) {
    return { ok: false, errorKey: "invalidServerArgs" };
  }
  const env = collectEntries(draft.env, false, false);
  if (!env.ok) {
    return env;
  }
  const secretEnv = collectEntries(draft.newSecretEnv, false, true);
  if (!secretEnv.ok) {
    return secretEnv;
  }
  const cwd = draft.cwd.trim();
  return {
    ok: true,
    server: {
      kind: "stdio",
      command,
      args,
      ...(cwd !== "" ? { cwd } : {}),
      ...(Object.keys(env.values).length > 0 ? { env: env.values } : {}),
      ...(Object.keys(secretEnv.values).length > 0 ? { secretEnv: secretEnv.values } : {}),
      ...(draft.removedSecretEnv.length > 0
        ? { removeSecretEnv: [...draft.removedSecretEnv] }
        : {}),
      ...buildCommonOptions(draft),
    },
  };
}

export function buildServerUpsertInput(
  draft: ServerDraft,
  existingName: string | undefined,
  expectedServerRevision?: number,
):
  | { readonly ok: true; readonly input: UpsertServerInput }
  | { readonly ok: false; readonly errorKey: ValidationErrorKey } {
  const name = draft.name.trim();
  if (name === "") {
    return { ok: false, errorKey: "invalidServerName" };
  }
  if (draft.idleTimeout !== undefined && !isTimeoutInRange(draft.idleTimeout, IDLE_TIMEOUT_RANGE)) {
    return { ok: false, errorKey: "invalidIdleTimeout" };
  }
  if (
    draft.requestTimeoutMs !== undefined &&
    !isTimeoutInRange(draft.requestTimeoutMs, REQUEST_TIMEOUT_RANGE)
  ) {
    return { ok: false, errorKey: "invalidRequestTimeout" };
  }
  const built = draft.kind === "http" ? buildHttpUpsert(draft) : buildStdioUpsert(draft);
  if (!built.ok) {
    return built;
  }
  return {
    ok: true,
    input: {
      name,
      ...(existingName !== undefined ? { previousName: existingName } : {}),
      ...(existingName !== undefined && expectedServerRevision !== undefined
        ? { expectedServerRevision }
        : {}),
      server: built.server,
    },
  };
}
