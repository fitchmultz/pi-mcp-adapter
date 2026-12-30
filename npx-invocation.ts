import { platform } from "node:os";

export interface ParsedInvocation {
  packageSpec: string;
  binName?: string;
  extraArgs: string[];
}
export interface ParsedPackageSpec {
  packageName: string;
  exactVersion?: string;
}
const EXACT_PACKAGE_VERSION_RE =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?(?:\+[0-9A-Za-z][0-9A-Za-z.-]*)?$/;

const NPX_EXECUTABLES = new Set(["npx", "npx.cmd", "npx.exe"]);
const NPM_EXECUTABLES = new Set(["npm", "npm.cmd", "npm.exe"]);

function isAbsoluteCommandPath(command: string): boolean {
  return command.startsWith("/") || /^[A-Za-z]:[\\/]/.test(command) || command.startsWith("\\\\");
}

/** Classify bare or absolute npx/npm executables; leave bunx, pnpx, and relative scripts untouched. */
export function classifyNpxCommand(command: string): "npx" | "npm" | null {
  if (/[\\/]/.test(command) && !isAbsoluteCommandPath(command)) {
    return null;
  }
  const basename = command.split(/[\\/]/).at(-1) ?? "";
  const base = platform() === "win32" ? basename.toLowerCase() : basename;
  if (NPX_EXECUTABLES.has(base)) {
    return "npx";
  }
  return NPM_EXECUTABLES.has(base) ? "npm" : null;
}

type Option =
  | { kind: "yes" }
  | { kind: "package"; value: string; consumed: number }
  | { kind: "positional" }
  | { kind: "invalid" };

function separatedPackage(next: string | undefined): Option {
  return next === undefined || next === "" || next.startsWith("-")
    ? { kind: "invalid" }
    : { kind: "package", value: next, consumed: 1 };
}

function readOption(arg: string, next: string | undefined, shortPackage: boolean): Option {
  if (arg === "-y" || arg === "--yes") {
    return { kind: "yes" };
  }
  if (arg === "--package" || (shortPackage && arg === "-p")) {
    return separatedPackage(next);
  }
  if (arg.startsWith("--package=")) {
    const value = arg.slice("--package=".length);
    return value === "" ? { kind: "invalid" } : { kind: "package", value, consumed: 0 };
  }
  return { kind: arg.startsWith("-") ? "invalid" : "positional" };
}

function leadingOptions(
  args: string[],
  stopAtPositional: boolean,
): {
  packageSpec?: string;
  positionals: string[];
} | null {
  let packageSpec: string | undefined;
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) {
      return null;
    }
    const option = readOption(arg, args[i + 1], stopAtPositional);
    switch (option.kind) {
      case "invalid":
        return null;
      case "yes":
        break;
      case "package":
        if (packageSpec !== undefined) {
          return null;
        }
        packageSpec = option.value;
        i += option.consumed;
        break;
      case "positional":
        if (stopAtPositional) {
          positionals.push(...args.slice(i));
          return { ...(packageSpec !== undefined ? { packageSpec } : {}), positionals };
        }
        return null;
    }
  }
  return { ...(packageSpec !== undefined ? { packageSpec } : {}), positionals };
}

function parseNpxArgs(args: string[]): ParsedInvocation | null {
  const separatorIndex = args.indexOf("--");
  let options = leadingOptions(args, true);
  // npx inserts its own separator before the first positional argument. Only
  // a separator before that argument belongs to npx itself.
  if (options === null && separatorIndex >= 0) {
    const before = leadingOptions(args.slice(0, separatorIndex), true);
    if (before?.positionals.length === 0) {
      options = { ...before, positionals: args.slice(separatorIndex + 1) };
    }
  }
  if (!options) {
    return null;
  }
  const positional = options.positionals[0];
  if (positional === undefined || positional === "") {
    return null;
  }
  const extraArgs = options.positionals.slice(1);
  return options.packageSpec === undefined
    ? { packageSpec: positional, extraArgs }
    : { packageSpec: options.packageSpec, binName: positional, extraArgs };
}

function parseNpmExecArgs(args: string[]): ParsedInvocation | null {
  if (args[0] !== "exec") {
    return null;
  }
  const execArgs = args.slice(1);
  const separatorIndex = execArgs.indexOf("--");
  if (separatorIndex < 0) {
    return null;
  }
  const options = leadingOptions(execArgs.slice(0, separatorIndex), false);
  const after = execArgs.slice(separatorIndex + 1);
  const binName = after[0];
  if (options?.packageSpec === undefined || binName === undefined || binName === "") {
    return null;
  }
  return { packageSpec: options.packageSpec, binName, extraArgs: after.slice(1) };
}

export function parseInvocation(command: string, args: string[]): ParsedInvocation | null {
  const kind = classifyNpxCommand(command);
  if (kind === "npx") {
    return parseNpxArgs(args);
  }
  return kind === "npm" ? parseNpmExecArgs(args) : null;
}

function splitPackageVersion(
  spec: string,
): { packageName: string; requestedVersion?: string } | null {
  if (spec.startsWith("@") && !spec.includes("/")) {
    return null;
  }
  const index = spec.startsWith("@") ? spec.lastIndexOf("@") : spec.indexOf("@");
  const hasVersion = spec.startsWith("@") ? index > spec.indexOf("/") : index >= 0;
  return hasVersion
    ? { packageName: spec.slice(0, index), requestedVersion: spec.slice(index + 1) }
    : { packageName: spec };
}

export function parsePackageSpec(spec: string): ParsedPackageSpec | null {
  const split = splitPackageVersion(spec);
  // Optimize only plain registry names. In particular, npm treats unscoped
  // paths, tarball suffixes, hosted git shorthand, and URL schemes differently.
  if (
    !split ||
    !/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i.test(split.packageName) ||
    /\.(?:tgz|tar\.gz|tar)$/i.test(split.packageName)
  ) {
    return null;
  }
  const exactVersion = split.requestedVersion?.replace(/^=/, "").replace(/^v/i, "");
  if (
    split.requestedVersion !== undefined &&
    (exactVersion === undefined ||
      exactVersion === "" ||
      !EXACT_PACKAGE_VERSION_RE.test(exactVersion))
  ) {
    return null;
  }
  return {
    packageName: split.packageName,
    ...(exactVersion !== undefined ? { exactVersion } : {}),
  };
}
