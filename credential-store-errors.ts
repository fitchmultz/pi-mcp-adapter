import { StorageLockBusyError } from "./storage-lock.ts";

export class AndroidKeystoreRecordError extends Error {
  constructor() {
    super(
      "Android Keystore cannot decrypt the saved login. Run /mcp logout <server> and sign in again.",
    );
    this.name = "AndroidKeystoreRecordError";
  }
}

export class InvalidOAuthCredentialRecordError extends Error {
  override readonly name = "InvalidOAuthCredentialRecordError";
}

function credentialStoreMessage(message: string, cause: unknown): string {
  if (cause instanceof AndroidKeystoreRecordError) {
    return `${message}. ${cause.message}`;
  }
  if (isAndroidStorageFailure(cause)) {
    return `${message}. Android/Termux: install the termux-api package and the matching Termux:API app, then check that termux-keystore list works. Alternatively, configure a supported OS credential store. No plaintext fallback is used.`;
  }
  if (isNativeKeyringLoaderFailure(cause)) {
    return `${message}. ${nativeKeyringLoaderGuidance}`;
  }
  if (isMacKeychainInteractionDenied(cause)) {
    return `${message}. ${macKeychainGuidance}`;
  }
  return message;
}

const nativeKeyringLoaderGuidance =
  "The native OS credential store module could not be loaded. Reinstall @fitchmultz/pi-mcp-adapter (including its @napi-rs/keyring dependency) and retry.";
const macKeychainGuidance =
  "macOS Keychain disallowed user interaction. Unlock the keychain in the same session and retry. Over SSH, run `security unlock-keychain` and enter your password at the prompt. If Keychain needs an approval prompt, retry from a macOS desktop session.";

export class OAuthCredentialStoreError extends Error {
  readonly code = "OAUTH_CREDENTIAL_STORE_UNAVAILABLE";
  readonly operation: "read" | "write" | "remove";

  constructor(message: string, operation: "read" | "write" | "remove", cause: unknown) {
    super(credentialStoreMessage(message, cause), { cause });
    this.operation = operation;
    this.name = "OAuthCredentialStoreError";
  }
}

export function causeChainContains(error: unknown, pattern: RegExp): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while ((typeof current === "object" && current !== null) || typeof current === "function") {
    if (seen.has(current)) {
      break;
    }
    seen.add(current);
    const values: readonly unknown[] = [
      "name" in current ? current.name : undefined,
      "message" in current ? current.message : undefined,
      "code" in current ? current.code : undefined,
    ];
    if (
      values.some(
        (value) =>
          (typeof value === "string" || typeof value === "number") && pattern.test(String(value)),
      )
    ) {
      return true;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

function isAndroidStorageFailure(error: unknown): boolean {
  return (
    process.platform === "android" &&
    ((error instanceof Error && error.name === "AndroidKeystoreError") ||
      isNativeKeyringLoaderFailure(error))
  );
}

function isNativeKeyringLoaderFailure(error: unknown): boolean {
  return causeChainContains(error, /^Failed to load @napi-rs\/keyring(?:;| in recovery helper|:)/);
}

function isMacKeychainInteractionDenied(error: unknown): boolean {
  return (
    process.platform === "darwin" &&
    causeChainContains(
      error,
      /\berrSecInteractionNotAllowed\b|\buser interaction is not allowed\b|(?<!\d)-25308\b/i,
    )
  );
}

export function formatOAuthCredentialStoreUnavailable(error: OAuthCredentialStoreError): string {
  if (
    error.cause instanceof StorageLockBusyError ||
    causeChainContains(error.cause, /database is locked|SQLITE_BUSY/)
  ) {
    return "OAuth credential storage is busy in another process. Retry after its operation finishes.";
  }
  if (
    causeChainContains(
      error.cause,
      /Missing OAuth credential chunk |OAuth credential chunk digest mismatch /,
    )
  ) {
    return "OAuth credential record is incomplete or corrupted. Run /mcp logout <server> and sign in again.";
  }
  if (error.cause instanceof AndroidKeystoreRecordError || isAndroidStorageFailure(error.cause)) {
    return error.message;
  }
  if (isNativeKeyringLoaderFailure(error.cause)) {
    return `OAuth credential store unavailable. ${nativeKeyringLoaderGuidance}`;
  }
  if (isMacKeychainInteractionDenied(error.cause)) {
    return `OAuth credential store unavailable. ${macKeychainGuidance}`;
  }
  if (
    process.platform === "linux" &&
    causeChainContains(error.cause, /key\s*(?:has been\s*)?revoked|keyrevoked/i)
  ) {
    return "OAuth credential store unavailable: the Linux session keyring may be revoked. Start Pi from a fresh login/keyring session and retry.";
  }
  return "OAuth credential store unavailable. Configure or unlock the OS credential store and retry.";
}
