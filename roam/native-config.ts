import type { ServerEntry } from "../config-types.ts";

export const NATIVE_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "exposure",
  "toolExposure",
]);

export function isNativeOverrideEntry(entry: Record<string, unknown>): boolean {
  const keys = Object.keys(entry);
  return keys.length > 0 && keys.every((key) => NATIVE_OVERRIDE_KEYS.has(key));
}

export interface NativeTimeoutProtocol {
  readonly requestTimeoutMs?: number;
  readonly protocolVersion?: NonNullable<ServerEntry["protocolVersion"]>;
}

const MAX_REQUEST_TIMEOUT_MS = 2_147_483_647;

export function nativeTimeoutProtocol(entry: Record<string, unknown>): NativeTimeoutProtocol {
  let requestTimeoutMs: number | undefined;
  if (
    typeof entry["timeout"] === "number" &&
    Number.isFinite(entry["timeout"]) &&
    entry["timeout"] > 0
  ) {
    requestTimeoutMs = Math.min(
      MAX_REQUEST_TIMEOUT_MS,
      Math.max(1, Math.round(entry["timeout"] * 1000)),
    );
  }
  let protocolVersion: NonNullable<ServerEntry["protocolVersion"]> | undefined;
  if (entry["protocol"] === "auto") {
    protocolVersion =
      typeof entry["command"] === "string" && entry["command"] !== "" ? "legacy" : "auto";
  } else if (entry["protocol"] === "2026-07-28") {
    protocolVersion = entry["protocol"];
  }
  return {
    ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
    ...(protocolVersion !== undefined ? { protocolVersion } : {}),
  };
}
