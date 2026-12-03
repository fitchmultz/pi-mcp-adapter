import type { ClientOptions } from "@modelcontextprotocol/client";
import type { ServerEntry, OAuthConfig } from "./config-types.ts";
import { isConfigObject, serverFields } from "./config-validation.ts";

export function protocolClientOptions(
  protocol: NonNullable<ServerEntry["protocolVersion"]>,
): Pick<ClientOptions, "versionNegotiation" | "supportedProtocolVersions"> {
  if (protocol === "2026-07-28") {
    return { versionNegotiation: { mode: { pin: protocol } } };
  }
  if (protocol === "2025-11-25") {
    return { versionNegotiation: { mode: "legacy" }, supportedProtocolVersions: [protocol] };
  }
  return { versionNegotiation: { mode: protocol } };
}

/** Protocol options also enter from untyped file and JavaScript callers. */
export function validateUnknownServerProtocolConfig(definition: unknown): void {
  if (typeof definition !== "object" || definition === null) {
    return;
  }
  if ("protocolVersion" in definition) {
    validateProtocolVersion(definition.protocolVersion);
  }
  if (
    "retryOnTransportFailure" in definition &&
    definition.retryOnTransportFailure !== undefined &&
    typeof definition.retryOnTransportFailure !== "boolean"
  ) {
    throw new Error("retryOnTransportFailure must be a boolean");
  }
  if ("oauth" in definition) {
    validateIssuerOption(definition.oauth);
  }
}

function validateIssuerOption(oauth: unknown): void {
  if (
    isConfigObject(oauth) &&
    oauth.skipIssuerMetadataValidation !== undefined &&
    typeof oauth.skipIssuerMetadataValidation !== "boolean"
  ) {
    throw new Error("oauth.skipIssuerMetadataValidation must be a boolean");
  }
}

export function isNonInteractiveOAuth(config: OAuthConfig | false | null | undefined): boolean {
  return (
    config !== false &&
    config !== null &&
    config !== undefined &&
    (config.grantType === "client_credentials" || config.crossAppAccess !== undefined)
  );
}

/** Validate protocol options for both file and in-memory configurations. */
export function validateServerProtocolConfig(definition: ServerEntry): void {
  validateUnknownServerProtocolConfig(definition);
}

/** Only the literal boolean `true` disables a server. */
export function isServerDisabled(definition: ServerEntry | undefined): boolean {
  return definition?.disabled === true;
}

/** Whether a server connects automatically during session startup. */
export function startsAtBoot(definition: Pick<ServerEntry, "lifecycle"> | undefined): boolean {
  const mode = definition?.lifecycle ?? "lazy";
  return mode === "keep-alive" || mode === "eager";
}

function validateProtocolVersion(value: unknown): void {
  if (value !== undefined && !serverFields.protocolVersion(value)) {
    throw new Error("protocolVersion must be auto, legacy, 2025-11-25, or 2026-07-28");
  }
}
