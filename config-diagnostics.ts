import type {
  ImportKind,
  McpConfig,
  McpConfigValidationError,
  McpSettings,
  ServerEntry,
} from "./config-types.ts";
import { validateUnknownServerProtocolConfig } from "./config-protocol.ts";
import {
  validateOAuthClientMetadataUrl,
  validateOAuthCrossAppAccess,
  validateOAuthPrivateKeyJwt,
} from "./mcp-oauth-config.ts";
import {
  configuredTransportFields,
  crossAppAccessFields,
  crossAppAccessRequiredFields,
  FOOTER_STATUSES,
  getOwnRecordValue,
  HOST_CONFIG_DISCOVERY_MODES,
  NATIVE_TOOL_EXPOSURES,
  OAUTH_CLIENT_REGISTRATION_MODES,
  OAUTH_GRANT_TYPES,
  privateKeyJwtFields,
  privateKeyJwtRequiredFields,
  SERVER_AUTH_MODES,
  SERVER_LIFECYCLES,
  SERVER_PROTOCOL_VERSIONS,
  TOOL_PREFIXES,
  UI_TOOL_CONSENTS,
  UI_VIEWERS,
  isBoolean,
  isConfigObject,
  isImportKind,
  isMcpSettings,
  isServerEntry,
  isUnknownArray,
  oauthFields,
  outputGuardFields,
  serverFields,
  setOwnRecordValue,
  settingsFields,
  traceFields,
} from "./config-validation.ts";
import {
  CONFIG_FINITE_NUMERIC_FIELDS,
  CONFIG_NON_NEGATIVE_NUMERIC_FIELDS,
  CONFIG_POSITIVE_NUMERIC_FIELDS,
  CONFIG_TYPO_HINTS,
  type ValidationScope,
} from "./config-validation-hints.ts";

const TOP_LEVEL_KEYS = new Set(["mcpServers", "imports", "settings", "$schema", "extension"]);
const SERVER_KEY_SET = new Set([...Object.keys(serverFields), "extension"]);
const OAUTH_KEY_SET = new Set([...Object.keys(oauthFields), "extension"]);
const PRIVATE_KEY_JWT_KEY_SET = new Set([...Object.keys(privateKeyJwtFields), "extension"]);
const CROSS_APP_ACCESS_KEY_SET = new Set([...Object.keys(crossAppAccessFields), "extension"]);
const SETTINGS_KEY_SET = new Set([...Object.keys(settingsFields), "extension"]);
const OUTPUT_GUARD_KEY_SET = new Set(Object.keys(outputGuardFields));
const TRACE_KEY_SET = new Set(Object.keys(traceFields));
const FINITE_NUMERIC_FIELDS = CONFIG_FINITE_NUMERIC_FIELDS;
const POSITIVE_NUMERIC_FIELDS = CONFIG_POSITIVE_NUMERIC_FIELDS;
const NON_NEGATIVE_NUMERIC_FIELDS = CONFIG_NON_NEGATIVE_NUMERIC_FIELDS;
const TYPO_HINTS = CONFIG_TYPO_HINTS;

interface FieldDiagnosticTarget {
  filePath: string;
  scope: "server" | "setting";
  field: string;
  serverName?: string;
}

function resolveFieldErrorKind(
  isNumBound: boolean,
  scope: "server" | "setting",
): "invalid_numeric_bound" | "invalid_server" | "invalid_setting" {
  if (isNumBound) {
    return "invalid_numeric_bound";
  }
  return scope === "server" ? "invalid_server" : "invalid_setting";
}

function numericFieldRequirement(leaf: string): string | undefined {
  if (POSITIVE_NUMERIC_FIELDS.has(leaf)) {
    return "a positive finite number";
  }
  if (FINITE_NUMERIC_FIELDS.has(leaf)) {
    return "a finite number";
  }
  if (NON_NEGATIVE_NUMERIC_FIELDS.has(leaf)) {
    return "a non-negative finite number";
  }
  return undefined;
}

function fieldChoices(field: string): readonly unknown[] | undefined {
  const leaf = field.includes(".") ? (field.split(".").at(-1) ?? field) : field;
  switch (leaf) {
    case "protocolVersion":
      return SERVER_PROTOCOL_VERSIONS;
    case "auth":
      return [...SERVER_AUTH_MODES, false];
    case "lifecycle":
      return SERVER_LIFECYCLES;
    case "toolPrefix":
      return TOOL_PREFIXES;
    case "uiViewer":
      return UI_VIEWERS;
    case "uiToolConsent":
      return UI_TOOL_CONSENTS;
    case "mcpFooterStatus":
      return FOOTER_STATUSES;
    case "hostConfigDiscovery":
      return HOST_CONFIG_DISCOVERY_MODES;
    case "grantType":
      return OAUTH_GRANT_TYPES;
    case "clientRegistration":
      return OAUTH_CLIENT_REGISTRATION_MODES;
    case "toolExposure":
      return NATIVE_TOOL_EXPOSURES;
    default:
      return undefined;
  }
}

function formatChoices(values: readonly unknown[]): string {
  const formatted = values.map((value) =>
    typeof value === "string" ? `"${value}"` : String(value),
  );
  if (formatted.length <= 1) {
    return formatted[0] ?? "";
  }
  if (formatted.length === 2) {
    return `${formatted[0] ?? ""} or ${formatted[1] ?? ""}`;
  }
  return `${formatted.slice(0, -1).join(", ")}, or ${formatted.at(-1) ?? ""}`;
}

function pushNumericOrFieldError(
  errors: McpConfigValidationError[],
  target: FieldDiagnosticTarget,
  value: unknown,
): void {
  const { filePath, scope, field, serverName } = target;
  const leaf = field.includes(".") ? (field.split(".").at(-1) ?? field) : field;
  const requirement = numericFieldRequirement(leaf);
  const isNumBound = requirement !== undefined;
  const choices = isNumBound ? undefined : fieldChoices(field);
  const prefix = serverName !== undefined ? `Server "${serverName}" ` : "";
  let message: string;
  if (requirement !== undefined) {
    const got = typeof value === "number" ? String(value) : typeof value;
    message = `${prefix}field "${field}" must be ${requirement} (got ${got})`;
  } else if (choices !== undefined) {
    const allowed = formatChoices(choices);
    message =
      leaf === "toolExposure"
        ? `${prefix}field "${field}" must be an object mapping tool names to ${allowed}`
        : `${prefix}field "${field}" must be ${allowed}`;
  } else {
    message = `${prefix}invalid value for "${field}"`;
  }
  errors.push({
    severity: "error",
    kind: resolveFieldErrorKind(isNumBound, scope),
    filePath,
    ...(serverName !== undefined ? { serverName } : {}),
    field,
    message,
  });
}

function formatTargetLabel(scope: ValidationScope, serverName?: string): string {
  if (serverName !== undefined) {
    return scope === "oauth" ? `server "${serverName}" oauth` : `server "${serverName}"`;
  }
  return scope === "top" ? "config" : scope;
}

function collectUnknownKeys(input: {
  raw: Record<string, unknown>;
  allowed: ReadonlySet<string>;
  scope: ValidationScope;
  filePath: string;
  errors: McpConfigValidationError[];
  serverName?: string;
  fieldPrefix?: string;
  targetLabel?: string;
}): void {
  const { raw, allowed, scope, filePath, errors, serverName } = input;
  const hints = TYPO_HINTS[scope];
  const targetLabel = input.targetLabel ?? formatTargetLabel(scope, serverName);
  const fieldPrefix = input.fieldPrefix ?? (scope === "oauth" ? "oauth." : "");
  for (const key of Object.keys(raw)) {
    if (allowed.has(key)) {
      continue;
    }
    const qualifiedField = `${fieldPrefix}${key}`;
    const hint = getOwnRecordValue(hints, key);
    errors.push({
      severity: "warning",
      kind: "unknown_key",
      filePath,
      ...(serverName !== undefined ? { serverName } : {}),
      field: qualifiedField,
      message:
        hint !== undefined && hint.length > 0
          ? `Unknown key "${key}" in ${targetLabel}: ${hint}`
          : `Unknown key "${key}" in ${targetLabel}`,
    });
  }
}

function fieldTypeRequirement(field: string): string {
  const leaf = field.includes(".") ? (field.split(".").at(-1) ?? field) : field;
  switch (leaf) {
    case "privateKey":
      return "a string or JSON object";
    case "privateKeyJwt":
    case "crossAppAccess":
    case "claims":
      return "an object";
    default:
      return "a string";
  }
}

function diagnoseNestedOAuthObject(input: {
  rawValue: unknown;
  fieldName: "privateKeyJwt" | "crossAppAccess";
  fields: Record<string, (value: unknown) => boolean>;
  requiredFields: readonly string[];
  filePath: string;
  serverName: string;
  errors: McpConfigValidationError[];
}): void {
  const { rawValue, fieldName, fields, requiredFields, filePath, serverName, errors } = input;
  const fieldPath = `oauth.${fieldName}`;
  if (!isConfigObject(rawValue)) {
    errors.push({
      severity: "error",
      kind: "invalid_server",
      filePath,
      serverName,
      field: fieldPath,
      message: `Server "${serverName}" field "${fieldPath}" must be an object`,
    });
    return;
  }
  for (const [key, check] of Object.entries(fields)) {
    const nestedPath = `${fieldPath}.${key}`;
    if (!(key in rawValue)) {
      if (requiredFields.includes(key)) {
        errors.push({
          severity: "error",
          kind: "invalid_server",
          filePath,
          serverName,
          field: nestedPath,
          message: `Server "${serverName}" field "${nestedPath}" is required`,
        });
      }
      continue;
    }
    if (check(rawValue[key])) {
      continue;
    }
    if (numericFieldRequirement(key) !== undefined) {
      pushNumericOrFieldError(
        errors,
        { filePath, scope: "server", field: nestedPath, serverName },
        rawValue[key],
      );
      continue;
    }
    errors.push({
      severity: "error",
      kind: "invalid_server",
      filePath,
      serverName,
      field: nestedPath,
      message: `Server "${serverName}" field "${nestedPath}" must be ${fieldTypeRequirement(key)}`,
    });
  }
}

function diagnoseNestedOAuthFailure(
  oauth: Record<string, unknown>,
  filePath: string,
  serverName: string,
  errors: McpConfigValidationError[],
): void {
  let reported = false;
  for (const [field, check] of Object.entries(oauthFields)) {
    if (!(field in oauth) || check(oauth[field])) {
      continue;
    }
    reported = true;
    if (field === "privateKeyJwt") {
      diagnoseNestedOAuthObject({
        rawValue: oauth[field],
        fieldName: "privateKeyJwt",
        fields: privateKeyJwtFields,
        requiredFields: privateKeyJwtRequiredFields,
        filePath,
        serverName,
        errors,
      });
      continue;
    }
    if (field === "crossAppAccess") {
      diagnoseNestedOAuthObject({
        rawValue: oauth[field],
        fieldName: "crossAppAccess",
        fields: crossAppAccessFields,
        requiredFields: crossAppAccessRequiredFields,
        filePath,
        serverName,
        errors,
      });
      continue;
    }
    pushNumericOrFieldError(
      errors,
      { filePath, scope: "server", field: `oauth.${field}`, serverName },
      oauth[field],
    );
  }
  if (!reported) {
    errors.push({
      severity: "error",
      kind: "invalid_server",
      filePath,
      serverName,
      field: "oauth",
      message: `Server "${serverName}" has invalid "oauth" configuration`,
    });
  }
}

function diagnoseServerFailure(
  entry: Record<string, unknown>,
  filePath: string,
  serverName: string,
  errors: McpConfigValidationError[],
): void {
  let reported = false;
  for (const [field, check] of Object.entries(serverFields)) {
    if (!(field in entry) || check(entry[field])) {
      continue;
    }
    reported = true;
    if (field === "oauth" && isConfigObject(entry["oauth"])) {
      diagnoseNestedOAuthFailure(entry["oauth"], filePath, serverName, errors);
      continue;
    }
    pushNumericOrFieldError(errors, { filePath, scope: "server", field, serverName }, entry[field]);
  }
  if (!reported) {
    errors.push({
      severity: "error",
      kind: "invalid_server",
      filePath,
      serverName,
      message: `Invalid MCP server configuration: ${serverName}`,
    });
  }
}

function validateNestedSettingsSection(input: {
  rawSection: unknown;
  fields: Record<string, (entry: unknown) => boolean>;
  allowedKeys: ReadonlySet<string>;
  sectionName: "outputGuard" | "trace";
  filePath: string;
  errors: McpConfigValidationError[];
}): Record<string, unknown> | undefined {
  const { rawSection, fields, allowedKeys, sectionName, filePath, errors } = input;
  if (!isConfigObject(rawSection)) {
    pushNumericOrFieldError(errors, { filePath, scope: "setting", field: sectionName }, rawSection);
    return undefined;
  }
  collectUnknownKeys({
    raw: rawSection,
    allowed: allowedKeys,
    scope: sectionName,
    filePath,
    errors,
  });
  const valid: Record<string, unknown> = {};
  let retainedAny = false;
  for (const [key, value] of Object.entries(rawSection)) {
    const validator = getOwnRecordValue(fields, key);
    if (!validator || validator(value)) {
      setOwnRecordValue(valid, key, value);
      retainedAny = true;
    } else {
      pushNumericOrFieldError(
        errors,
        { filePath, scope: "setting", field: `${sectionName}.${key}` },
        value,
      );
    }
  }
  return retainedAny || Object.keys(rawSection).length === 0 ? valid : undefined;
}

function validateSettingEntry(input: {
  key: string;
  value: unknown;
  validated: Record<string, unknown>;
  filePath: string;
  errors: McpConfigValidationError[];
}): void {
  const { key, value, validated, filePath, errors } = input;
  if (key === "outputGuard" && !isBoolean(value)) {
    const section = validateNestedSettingsSection({
      rawSection: value,
      fields: outputGuardFields,
      allowedKeys: OUTPUT_GUARD_KEY_SET,
      sectionName: "outputGuard",
      filePath,
      errors,
    });
    if (section !== undefined) {
      validated["outputGuard"] = section;
    }
    return;
  }
  if (key === "trace") {
    const section = validateNestedSettingsSection({
      rawSection: value,
      fields: traceFields,
      allowedKeys: TRACE_KEY_SET,
      sectionName: "trace",
      filePath,
      errors,
    });
    if (section !== undefined) {
      validated["trace"] = section;
    }
    return;
  }
  const validator = getOwnRecordValue(
    settingsFields as Record<string, (entry: unknown) => boolean>,
    key,
  );
  if (!validator || validator(value)) {
    setOwnRecordValue(validated, key, value);
  } else {
    pushNumericOrFieldError(errors, { filePath, scope: "setting", field: key }, value);
  }
}

function validateSettingsObject(
  rawSettings: unknown,
  filePath: string,
  errors: McpConfigValidationError[],
): McpSettings | undefined {
  if (rawSettings === undefined) {
    return undefined;
  }
  const normalized =
    isConfigObject(rawSettings) && rawSettings["hostConfigDiscovery"] === "prompt"
      ? { ...rawSettings, hostConfigDiscovery: "off" }
      : rawSettings;
  if (!isConfigObject(normalized)) {
    pushNumericOrFieldError(errors, { filePath, scope: "setting", field: "settings" }, rawSettings);
    return undefined;
  }
  collectUnknownKeys({
    raw: normalized,
    allowed: SETTINGS_KEY_SET,
    scope: "settings",
    filePath,
    errors,
  });
  const validated: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(normalized)) {
    validateSettingEntry({ key, value, validated, filePath, errors });
  }
  return isMcpSettings(validated) ? validated : undefined;
}

function validateImportsField(
  rawImports: unknown,
  filePath: string,
  errors: McpConfigValidationError[],
): ImportKind[] | undefined {
  if (rawImports === undefined) {
    return undefined;
  }
  if (!isUnknownArray(rawImports)) {
    errors.push({
      severity: "error",
      kind: "invalid_import",
      filePath,
      field: "imports",
      message: '"imports" must be an array of supported client names',
    });
    return undefined;
  }
  const valid: ImportKind[] = [];
  for (const item of rawImports) {
    if (isImportKind(item)) {
      valid.push(item);
    } else {
      errors.push({
        severity: "error",
        kind: "invalid_import",
        filePath,
        field: "imports",
        message: `Unsupported import source "${String(item)}"`,
      });
    }
  }
  return valid;
}

function hasDynamicConfigValue(value: string): boolean {
  return value.includes("${") || value.includes("$env:") || value.includes("{env:");
}

function diagnoseOAuthSemantics(
  entry: ServerEntry,
  filePath: string,
  serverName: string,
  errors: McpConfigValidationError[],
): void {
  if (!isConfigObject(entry.oauth)) {
    return;
  }
  const report = (error: unknown): void => {
    errors.push({
      severity: "warning",
      kind: "invalid_server",
      filePath,
      serverName,
      field: "oauth",
      message: `Server "${serverName}": ${error instanceof Error ? error.message : String(error)}`,
    });
  };
  try {
    validateOAuthPrivateKeyJwt(entry.oauth);
  } catch (error) {
    report(error);
  }
  try {
    validateOAuthCrossAppAccess(entry.oauth);
  } catch (error) {
    report(error);
  }
  if (
    typeof entry.oauth["clientMetadataUrl"] === "string" &&
    !hasDynamicConfigValue(entry.oauth["clientMetadataUrl"])
  ) {
    try {
      validateOAuthClientMetadataUrl(entry.oauth["clientMetadataUrl"]);
    } catch (error) {
      report(error);
    }
  }
}

function collectOAuthUnknownKeys(
  oauth: Record<string, unknown>,
  serverName: string,
  filePath: string,
  errors: McpConfigValidationError[],
): void {
  collectUnknownKeys({
    raw: oauth,
    allowed: OAUTH_KEY_SET,
    scope: "oauth",
    filePath,
    errors,
    serverName,
  });
  if (isConfigObject(oauth["privateKeyJwt"])) {
    collectUnknownKeys({
      raw: oauth["privateKeyJwt"],
      allowed: PRIVATE_KEY_JWT_KEY_SET,
      scope: "oauth",
      filePath,
      errors,
      serverName,
      fieldPrefix: "oauth.privateKeyJwt.",
      targetLabel: `server "${serverName}" oauth.privateKeyJwt`,
    });
  }
  if (isConfigObject(oauth["crossAppAccess"])) {
    collectUnknownKeys({
      raw: oauth["crossAppAccess"],
      allowed: CROSS_APP_ACCESS_KEY_SET,
      scope: "oauth",
      filePath,
      errors,
      serverName,
      fieldPrefix: "oauth.crossAppAccess.",
      targetLabel: `server "${serverName}" oauth.crossAppAccess`,
    });
  }
}

export function validateServerEntryWithDiagnostics(input: {
  name: string;
  entry: unknown;
  filePath: string;
  errors: McpConfigValidationError[];
}): ServerEntry | undefined {
  const { name, entry, filePath, errors } = input;
  try {
    validateUnknownServerProtocolConfig(entry);
  } catch (error) {
    errors.push({
      severity: "error",
      kind: "invalid_server",
      filePath,
      serverName: name,
      message: `Server "${name}": ${error instanceof Error ? error.message : String(error)}`,
    });
    return undefined;
  }
  if (!isConfigObject(entry)) {
    errors.push({
      severity: "error",
      kind: "invalid_server",
      filePath,
      serverName: name,
      message: `Invalid MCP server configuration: ${name} (must be an object)`,
    });
    return undefined;
  }
  if (!isServerEntry(entry)) {
    diagnoseServerFailure(entry, filePath, name, errors);
    return undefined;
  }
  diagnoseOAuthSemantics(entry, filePath, name, errors);
  collectUnknownKeys({
    raw: entry,
    allowed: SERVER_KEY_SET,
    scope: "server",
    filePath,
    errors,
    serverName: name,
  });
  if (isConfigObject(entry["oauth"])) {
    collectOAuthUnknownKeys(entry["oauth"], name, filePath, errors);
  }
  return entry;
}

function extractValidatedServers(
  rawServers: unknown,
  filePath: string,
  errors: McpConfigValidationError[],
): Record<string, ServerEntry> {
  const mcpServers: Record<string, ServerEntry> = {};
  if (rawServers === undefined) {
    return mcpServers;
  }
  if (!isConfigObject(rawServers)) {
    errors.push({
      severity: "error",
      kind: "invalid_config_shape",
      filePath,
      field: "mcpServers",
      message: '"mcpServers" must be an object mapping server names to configurations',
    });
    return mcpServers;
  }
  for (const [name, entry] of Object.entries(rawServers)) {
    const validated = validateServerEntryWithDiagnostics({ name, entry, filePath, errors });
    if (validated !== undefined) {
      setOwnRecordValue(mcpServers, name, validated);
    }
  }
  return mcpServers;
}

export function diagnoseEffectiveTransportConflicts(
  config: McpConfig,
  filePathForServer: (serverName: string) => string,
): McpConfigValidationError[] {
  const errors: McpConfigValidationError[] = [];
  for (const [serverName, entry] of Object.entries(config.mcpServers)) {
    const transports = configuredTransportFields(entry);
    if (transports.length <= 1) {
      continue;
    }
    errors.push({
      severity: "error",
      kind: "invalid_server",
      filePath: filePathForServer(serverName),
      serverName,
      field: transports.slice(1).join(","),
      message: `Server "${serverName}" configures multiple transports (${transports
        .map((transport) => `"${transport}"`)
        .join(" and ")}); set only one of "command", "url", or "socket"`,
    });
  }
  return errors;
}

export function validateConfigWithDiagnostics(
  raw: unknown,
  filePath: string,
): { config: McpConfig; errors: McpConfigValidationError[] } {
  const errors: McpConfigValidationError[] = [];
  if (!isConfigObject(raw)) {
    errors.push({
      severity: "error",
      kind: "invalid_config_shape",
      filePath,
      message: "MCP config root must be a JSON object",
    });
    return { config: { mcpServers: {}, configErrors: errors }, errors };
  }
  collectUnknownKeys({ raw, allowed: TOP_LEVEL_KEYS, scope: "top", filePath, errors });
  const mcpServers = extractValidatedServers(raw["mcpServers"], filePath, errors);
  const imports = validateImportsField(raw["imports"], filePath, errors);
  const settings = validateSettingsObject(raw["settings"], filePath, errors);
  return {
    config: {
      mcpServers,
      ...(imports !== undefined ? { imports } : {}),
      ...(settings !== undefined ? { settings } : {}),
      ...(errors.length > 0 ? { configErrors: errors } : {}),
    },
    errors,
  };
}
