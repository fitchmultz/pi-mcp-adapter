import { basename, isAbsolute } from "node:path";
import { isGlobalServerDefinition } from "./config-server-scope.ts";
import type { ServerEntry } from "./types.ts";
import { isLiteralRecordKey } from "./literal-secrets.ts";
import { interpolateSecretExpression, isCommandSecret, resolveConfigPath } from "./utils.ts";

const SSH_LOCAL_PATH_FLAGS = new Set(["-E", "-I", "-S", "-i"]);
const SSH_FORWARD_FLAGS = new Set(["-D", "-L", "-R"]);
const SSH_FLAGS_WITH_VALUE = new Set([
  ...SSH_FORWARD_FLAGS,
  "-B",
  "-E",
  "-F",
  "-I",
  "-J",
  "-O",
  "-P",
  "-Q",
  "-S",
  "-W",
  "-b",
  "-c",
  "-e",
  "-i",
  "-l",
  "-m",
  "-o",
  "-p",
  "-w",
]);
// OpenSSH expands these in ssh.c, separately from the "none" handling in readconf.c.
const SSH_TILDE_OPTIONS = new Set([
  "certificatefile",
  "controlpath",
  "forwardagent",
  // OpenSSH 10.6p1 ssh.c:1792 expands system_hostfiles after `ssh -G` exits.
  "globalknownhostsfile",
  "identityagent",
  "identityfile",
  "revokedhostkeys",
  "userknownhostsfile",
]);
const SSH_NONE_OPTIONS = new Set([
  "controlpath",
  "globalknownhostsfile",
  "identityfile",
  "pkcs11provider",
  "revokedhostkeys",
  "securitykeyprovider",
  "userknownhostsfile",
]);
const SSH_LOCAL_PATH_OPTIONS = new Set([
  ...SSH_TILDE_OPTIONS,
  ...SSH_NONE_OPTIONS,
  "knownhostsfile",
  "xauthlocation",
]);
const SSH_COMMAND_OPTIONS = new Set(["knownhostscommand", "localcommand", "proxycommand"]);
const SSH_FORWARD_OPTIONS = new Set(["localforward", "remoteforward", "dynamicforward"]);
const SSH_PATH_ALIASES = new Map([
  ["identityfile2", "identityfile"],
  ["smartcarddevice", "pkcs11provider"],
]);

export function isAbsoluteLocalPath(value: string): boolean {
  const resolved = resolveConfigPath(value);
  return resolved !== undefined && isAbsolute(resolved);
}

export function isSshBinary(command: string): boolean {
  if (!isAbsolute(command) && (command.includes("/") || command.includes("\\"))) {
    return false;
  }
  const base = basename(command.replace(/\\/g, "/")).toLowerCase();
  return base === "ssh" || base === "ssh.exe";
}

function isCwdSafeForwardEndpoint(endpoint: string): boolean {
  const local =
    endpoint.startsWith("[") && endpoint.endsWith("]")
      ? endpoint.slice(1, -1)
      : endpoint.replace(/\\(.)/gs, "$1");
  return !local.includes("/") || isAbsolute(local);
}

function isCwdSafeForward(value: string, localListener: boolean, { env }: SshOptions): boolean {
  // OpenSSH readconf.c:parse_forward expands the full spec before splitting fields.
  const spec = value.replace(/\$\{([^}]+)\}/g, (reference: string, name: string) => {
    const resolved = sshEnv(name, env);
    return resolved === undefined || isCommandSecret(resolved) ? reference : resolved;
  });
  if (spec.includes("${")) {
    return false;
  }
  // -L and -D listen locally; -R connects locally unless it only specifies a listener.
  // OpenSSH treats bracketed fields literally and backslash escapes the next character.
  const endpoints = spec.trimStart().match(/\[[^\]]*\]|(?:\\.|[^:\\])+/gs) ?? [];
  if (!localListener && endpoints.length === 1) {
    return true;
  }
  return isCwdSafeForwardEndpoint((localListener ? endpoints[0] : endpoints.at(-1)) ?? "");
}

function sshOptionWords(value: string): string[] {
  // ssh_config separates arguments with whitespace outside quotes.
  const words = value.match(/(?:\\.|"[^"]*"|'[^']*'|[^\s"'\\])+/g) ?? [];
  const comment = words.findIndex((word) => word.startsWith("#"));
  if (comment !== -1) {
    words.length = comment;
  }
  return words.map((word) => word.replace(/^(['"])(.*)\1$/, "$2"));
}

interface SshOptions {
  readonly env: ServerEntry["env"];
  readonly seen: Set<string>;
}

function findEnvOverride(
  name: string,
  env: ServerEntry["env"],
): readonly [string, string] | undefined {
  if (env === undefined) {
    return undefined;
  }
  if (process.platform === "win32") {
    const match = Object.entries(env).findLast(([key]) => key.toUpperCase() === name.toUpperCase());
    return match !== undefined && typeof match[1] === "string" ? match : undefined;
  }
  const value = Object.hasOwn(env, name) ? env[name] : undefined;
  return typeof value === "string" ? [name, value] : undefined;
}

function sshEnv(name: string, env: ServerEntry["env"]): string | undefined {
  const match = findEnvOverride(name, env);
  if (match === undefined) {
    return process.env[name];
  }
  return isLiteralRecordKey(env, match[0]) ? match[1] : interpolateSecretExpression(match[1]);
}

function isCwdSafeDefaultAgent({ env }: SshOptions): boolean {
  const socket = sshEnv("SSH_AUTH_SOCK", env);
  return socket === undefined || socket.length === 0 || isAbsolute(socket);
}

function isCwdSafeAgentReference(value: string, { env }: SshOptions): boolean {
  const reference = /^\$(?:([a-z_]\w*)|\{([a-z_]\w*)\}(.*))$/i.exec(value);
  const name = reference?.[1] ?? reference?.[2];
  if (name === undefined) {
    return false;
  }
  const socket = sshEnv(name, env);
  return socket !== undefined && isAbsolute(socket + (reference?.[3] ?? ""));
}

function isCwdSafeAgent(key: string, word: string, options: SshOptions): boolean {
  if (key === "identityagent") {
    return word === "SSH_AUTH_SOCK" || word === "none" || isCwdSafeAgentReference(word, options);
  }
  return /^(?:yes|no|true|false)$/i.test(word) || isCwdSafeAgentReference(word, options);
}

function isCwdSafeSshOption(option: string, options: SshOptions): boolean {
  const match = /^\s*([^\s=]+)(?:\s*=\s*|\s+)(.*)$/.exec(option);
  if (!match) {
    return false;
  }
  const keyword = (match[1] ?? "").toLowerCase();
  const key = SSH_PATH_ALIASES.get(keyword) ?? keyword;
  const value = (match[2] ?? "").trim();
  if (key === "include") {
    // An absolute config path can still load cwd-relative settings.
    return false;
  }
  if (SSH_COMMAND_OPTIONS.has(key)) {
    // Even an absolute executable can use the local shell's working directory.
    return value.toLowerCase() === "none";
  }
  if (SSH_FORWARD_OPTIONS.has(key)) {
    return isCwdSafeForward(sshOptionWords(value).join(":"), key !== "remoteforward", options);
  }
  // OpenSSH uses the first IdentityAgent setting.
  if (key === "identityagent" && options.seen.has(key)) {
    return true;
  }
  options.seen.add(key);
  // Known path options also accept bare filenames. Check other options for relative paths.
  return sshOptionWords(value).every((word) => {
    if (isAbsolute(word) || (word.startsWith("~/") && SSH_TILDE_OPTIONS.has(key))) {
      return true;
    }
    if (key === "identityagent" || key === "forwardagent") {
      return isCwdSafeAgent(key, word, options);
    }
    if (SSH_LOCAL_PATH_OPTIONS.has(key) && word.toLowerCase() === "none") {
      return SSH_NONE_OPTIONS.has(key);
    }
    return !SSH_LOCAL_PATH_OPTIONS.has(key) && !word.startsWith(".") && !word.includes("/");
  });
}

function isCwdSafeSshFlagValue(flag: string, value: string, options: SshOptions): boolean {
  if (flag === "-F") {
    return value.toLowerCase() === "none";
  }
  if (SSH_FORWARD_FLAGS.has(flag)) {
    return isCwdSafeForward(value, flag !== "-R", options);
  }
  if (flag === "-o") {
    return isCwdSafeSshOption(value, options);
  }
  if (!SSH_LOCAL_PATH_FLAGS.has(flag)) {
    return true;
  }
  return (
    (flag === "-S" && value.toLowerCase() === "none") ||
    isAbsolute(value) ||
    ((flag === "-i" || flag === "-S") && value.startsWith("~/"))
  );
}

function parseSshOptionArg(
  arg: string,
  args: readonly string[],
  index: number,
  options: SshOptions,
): { readonly ok: boolean; readonly nextIndex: number } {
  for (let j = 1; j < arg.length; j += 1) {
    const flag = `-${arg[j] ?? ""}`;
    if (!SSH_FLAGS_WITH_VALUE.has(flag)) {
      continue;
    }
    const inline = j + 1 < arg.length;
    const value = inline ? arg.slice(j + 1) : args[index + 1];
    if (value === undefined || !isCwdSafeSshFlagValue(flag, value, options)) {
      return { ok: false, nextIndex: index };
    }
    return { ok: true, nextIndex: inline ? index : index + 1 };
  }
  return { ok: true, nextIndex: index };
}

export function hasCwdSafeSshArgs(args: readonly string[], env?: ServerEntry["env"]): boolean {
  const options: SshOptions = { env, seen: new Set() };
  let sawDestination = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      break;
    }
    if (arg === "-" || !arg.startsWith("-")) {
      if (sawDestination) {
        break;
      }
      sawDestination = true;
      continue;
    }
    const parsed = parseSshOptionArg(arg, args, i, options);
    if (!parsed.ok) {
      return false;
    }
    i = parsed.nextIndex;
  }
  // A jump host can inherit SSH_AUTH_SOCK before the destination's IdentityAgent takes effect.
  return isCwdSafeDefaultAgent(options);
}

function isCwdIndependentSshServer(definition: ServerEntry): boolean {
  return (
    isGlobalServerDefinition(definition) &&
    typeof definition.command === "string" &&
    isSshBinary(definition.command) &&
    hasCwdSafeSshArgs(definition.args ?? [], definition.env)
  );
}

export function isCwdSensitiveStdioServer(definition: ServerEntry): boolean {
  if (typeof definition.command !== "string" || definition.command === "") {
    return false;
  }
  if (definition.cwd !== undefined && definition.cwd !== "") {
    return !isAbsoluteLocalPath(definition.cwd);
  }
  return !isCwdIndependentSshServer(definition);
}
