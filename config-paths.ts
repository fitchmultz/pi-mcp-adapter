import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { join as joinPosix } from "node:path/posix";
import { expandHomePath, getAdapterPath, getAgentPath, getMetadataCachePath } from "./agent-dir.ts";
import type { ImportKind } from "./config-types.ts";
import type { ConfigSourceSpec } from "./config-contracts.ts";

// Source discovery is synchronous. Each walk gets a fresh snapshot, including
// nested reads from a source filter. Never retain paths across trust/cwd changes.
interface PathSnapshot {
  readonly exists: Map<string, boolean>;
  readonly canonical: Map<string, string>;
  readonly real: Map<string, string>;
  readonly dirs: Map<string, string[]>;
  readonly roots: Map<string, string[]>;
}

let snapshot: PathSnapshot | undefined;

export function withConfigPaths<T>(read: () => T): T {
  const previous = snapshot;
  snapshot = {
    real: new Map(),
    exists: new Map(),
    canonical: new Map(),
    dirs: new Map(),
    roots: new Map(),
  };
  try {
    return read();
  } finally {
    snapshot = previous;
  }
}

function memo<T>(cache: Map<string, T> | undefined, path: string, read: (path: string) => T): T {
  const cached = cache?.get(path);
  if (cached !== undefined) {
    return cached;
  }
  const value = read(path);
  cache?.set(path, value);
  return value;
}

export function configPathExists(path: string): boolean {
  return memo(snapshot?.exists, path, existsSync);
}

function configuredDirectory(envName: string, fallback: string): string {
  const configured = process.env[envName]?.trim();
  return configured !== undefined && configured !== ""
    ? resolve(expandHomePath(configured))
    : fallback;
}

function hasConfiguredDirectory(envName: string): boolean {
  const configured = process.env[envName]?.trim();
  return configured !== undefined && configured !== "";
}

export function getGenericGlobalConfigPath(): string {
  return join(homedir(), ".config", "mcp", "mcp.json");
}

function getAgentsGlobalConfigPaths(): readonly string[] {
  const home = homedir();
  return [join(home, ".agents", "mcp.json"), join(home, ".agents", "mcp", "mcp.json")];
}
const PROJECT_CONFIG_NAME = ".mcp.json";
const PROJECT_NATIVE_PI_CONFIG_NAME = ".pi/mcp.json";
const PROJECT_PI_CONFIG_NAME = ".pi/fitch-mcp-adapter/mcp.json";
const PROJECT_CONFIG_MARKERS = [
  PROJECT_CONFIG_NAME,
  PROJECT_NATIVE_PI_CONFIG_NAME,
  PROJECT_PI_CONFIG_NAME,
] as const;
export function repoPromptBinaryCandidates(): string[] {
  return [
    join(homedir(), "RepoPrompt", "repoprompt_cli"),
    "/Applications/Repo Prompt.app/Contents/MacOS/repoprompt-mcp",
  ];
}

export function importPaths(host: "local" | "remote" = "local"): Record<ImportKind, string[]> {
  const remote = host === "remote";
  const home = remote ? "~" : homedir();
  const joinPath = remote ? joinPosix : join;
  const directory = (envName: string, ...parts: string[]): string => {
    const fallback = joinPath(home, ...parts);
    return remote ? fallback : configuredDirectory(envName, fallback);
  };
  const xdgConfigHome = directory("XDG_CONFIG_HOME", ".config");
  const claudeConfigDir = directory("CLAUDE_CONFIG_DIR", ".claude");
  const claudeJsonPath =
    !remote && hasConfiguredDirectory("CLAUDE_CONFIG_DIR")
      ? joinPath(claudeConfigDir, ".claude.json")
      : joinPath(home, ".claude.json");
  const codexHome = directory("CODEX_HOME", ".codex");
  let claudeDesktopRoot = xdgConfigHome;
  if (remote || process.platform === "darwin") {
    claudeDesktopRoot = joinPath(home, "Library", "Application Support");
  } else if (process.platform === "win32") {
    claudeDesktopRoot = directory("APPDATA", "AppData", "Roaming");
  }
  return {
    cursor: [joinPath(home, ".cursor", "mcp.json")],
    "claude-code": [
      joinPath(claudeConfigDir, "mcp.json"),
      claudeJsonPath,
      joinPath(claudeConfigDir, "claude_desktop_config.json"),
    ],
    "claude-desktop": [joinPath(claudeDesktopRoot, "Claude", "claude_desktop_config.json")],
    codex: [joinPath(codexHome, "config.toml"), joinPath(codexHome, "config.json")],
    opencode: [
      joinPath(xdgConfigHome, "opencode", "opencode.json"),
      joinPath(xdgConfigHome, "opencode", "opencode.jsonc"),
    ],
    windsurf: [
      joinPath(home, ".codeium", "windsurf", "mcp_config.json"),
      joinPath(home, ".codeium", "windsurf-next", "mcp_config.json"),
      joinPath(home, ".windsurf", "mcp.json"),
    ],
    vscode: [".vscode/mcp.json"],
  };
}

export function getPiGlobalConfigPath(overridePath?: string): string {
  return overridePath !== undefined && overridePath !== ""
    ? resolve(expandHomePath(overridePath))
    : getAdapterPath("mcp.json");
}

export function getGlobalNativePiConfigPath(): string {
  return getAgentPath("mcp.json");
}

function walkConfigAncestry(start: string): string[] {
  if (isHomePath(start)) {
    return [start];
  }
  const dirs: string[] = [];
  let current = start;
  while (true) {
    if (isHomePath(current)) {
      break;
    }
    dirs.push(current);
    if (configPathExists(join(current, ".git"))) {
      return dirs;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  // Outside a Git repository, stay inside cwd rather than walking up to shared ancestors like /tmp.
  return [start];
}

function walkProjectConfigDirs(cwd: string): string[] {
  const rawStart = resolve(cwd);
  const canonicalStart = canonicalPath(cwd);
  const rawByCanonical = new Map<string, string>();
  for (const dir of walkConfigAncestry(rawStart)) {
    const key = canonicalPath(dir);
    if (!rawByCanonical.has(key)) {
      rawByCanonical.set(key, dir);
    }
  }
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const dir of walkConfigAncestry(canonicalStart)) {
    const key = canonicalPath(dir);
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(rawByCanonical.get(key) ?? dir);
    }
  }
  return dirs;
}

function resolveProjectConfigPath(cwd: string, relativePath: string): string {
  const dirs = memo(snapshot?.dirs, cwd, walkProjectConfigDirs);
  for (const dir of dirs) {
    const candidate = join(dir, relativePath);
    if (configPathExists(candidate)) {
      return candidate;
    }
  }
  const fallbackDir =
    dirs.find((dir) =>
      PROJECT_CONFIG_MARKERS.some((marker) => configPathExists(join(dir, marker))),
    ) ??
    dirs.find((dir) => configPathExists(join(dir, ".git"))) ??
    dirs[0] ??
    resolve(cwd);
  return join(fallbackDir, relativePath);
}

export function getProjectConfigPath(cwd = process.cwd()): string {
  return resolveProjectConfigPath(cwd, PROJECT_CONFIG_NAME);
}

export function getProjectNativePiConfigPath(cwd = process.cwd()): string {
  return resolveProjectConfigPath(cwd, PROJECT_NATIVE_PI_CONFIG_NAME);
}

export function getProjectPiConfigPath(cwd = process.cwd()): string {
  return resolveProjectConfigPath(cwd, PROJECT_PI_CONFIG_NAME);
}

export function canonicalPath(path: string): string {
  return memo(snapshot?.canonical, resolve(path), resolveCanonicalPath);
}

function resolveCanonicalPath(resolvedPath: string): string {
  let existingPath = resolvedPath;
  while (!configPathExists(existingPath)) {
    const parent = dirname(existingPath);
    if (parent === existingPath) {
      return resolvedPath;
    }
    existingPath = parent;
  }

  try {
    const real = memo(snapshot?.real, existingPath, (path) => realpathSync(path));
    return resolve(real, relative(existingPath, resolvedPath));
  } catch {
    return resolvedPath;
  }
}

export function isPathInsideProject(path: string, cwd: string): boolean {
  const projectRoots = findProjectRoots(cwd);
  const roots = projectRoots.length > 0 ? projectRoots : fallbackProjectRoots(cwd);
  const contains = (root: string, candidate: string): boolean => {
    const pathFromRoot = relative(root, candidate);
    return (
      pathFromRoot === "" ||
      (pathFromRoot !== ".." && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot))
    );
  };
  return roots.some(
    (root) =>
      contains(resolve(root), resolve(path)) || contains(canonicalPath(root), canonicalPath(path)),
  );
}

function fallbackProjectRoots(cwd: string): string[] {
  return isHomePath(cwd) ? [] : [cwd];
}

export function isMetadataCacheEnabled(cwd: string, trusted: boolean, agentDir?: string): boolean {
  return trusted || !isPathInsideProject(getMetadataCachePath(agentDir), cwd);
}

export function isProjectConfigSource(source: ConfigSourceSpec, cwd: string): boolean {
  return source.scope === "project" || isPathInsideProject(source.readPath, cwd);
}

export function samePath(left: string, right: string): boolean {
  return resolve(left) === resolve(right) || canonicalPath(left) === canonicalPath(right);
}

function getGlobalConfigSources(
  userPath: string,
  globalNativePiPath: string,
  target: ReturnType<typeof getPiGlobalWriteTarget>,
  aliasesProjectConfig: boolean,
): ConfigSourceSpec[] {
  const { writePath: userWritePath } = target;
  const genericGlobalPath = getGenericGlobalConfigPath();
  const agentsGlobalPaths = getAgentsGlobalConfigPaths();
  const sources: ConfigSourceSpec[] = [];
  if (!samePath(genericGlobalPath, userPath)) {
    sources.push({
      id: "shared-global",
      label: "user-global standard MCP",
      readPath: genericGlobalPath,
      writePath: userWritePath,
      kind: "import",
      importKind: "global MCP config",
      shared: true,
      scope: "global",
    });
  }
  sources.push(...getAgentsGlobalSources(userPath, userWritePath));
  if (
    !samePath(globalNativePiPath, userPath) &&
    !samePath(globalNativePiPath, genericGlobalPath) &&
    !agentsGlobalPaths.some((agentsPath) => samePath(agentsPath, globalNativePiPath))
  ) {
    sources.push({
      id: "native-pi-global",
      label: "user-global native Pi MCP",
      readPath: globalNativePiPath,
      writePath: userWritePath,
      kind: "user",
      shared: true,
      scope: "global",
    });
  }
  if (!aliasesProjectConfig) {
    sources.push({
      id: "pi-global",
      label: "Pi global override",
      readPath: userPath,
      writePath: userWritePath,
      kind: "user",
      shared: false,
      scope: "global",
    });
  }
  return sources;
}

function getProjectConfigSources(paths: {
  readonly globalNativePiPath: string;
  readonly projectPath: string;
  readonly projectNativePiPath: string;
  readonly projectPiPath: string;
}): ConfigSourceSpec[] {
  const { globalNativePiPath, projectPath, projectNativePiPath, projectPiPath } = paths;
  const sources: ConfigSourceSpec[] = [];
  sources.push({
    id: "shared-project",
    label: "project standard MCP",
    readPath: projectPath,
    writePath: projectPiPath,
    kind: "project",
    shared: true,
    scope: "project",
  });
  if (
    !samePath(projectNativePiPath, globalNativePiPath) &&
    !samePath(projectNativePiPath, projectPath) &&
    !samePath(projectNativePiPath, projectPiPath)
  ) {
    sources.push({
      id: "native-pi-project",
      label: "project native Pi MCP",
      readPath: projectNativePiPath,
      writePath: projectPiPath,
      kind: "project",
      shared: true,
      scope: "project",
    });
  }
  if (!samePath(projectPiPath, projectPath)) {
    sources.push({
      id: "pi-project",
      label: "project Pi override",
      readPath: projectPiPath,
      writePath: projectPiPath,
      kind: "project",
      shared: false,
      scope: "project",
    });
  }
  return sources;
}

export function getPiGlobalWriteTarget(
  overridePath?: string,
  cwd = process.cwd(),
): { readonly writePath: string; readonly aliasesSharedProject: boolean } {
  const userPath = getPiGlobalConfigPath(overridePath);
  const projectPath = getProjectConfigPath(cwd);
  const projectNativePiPath = getProjectNativePiConfigPath(cwd);
  const aliasesSharedProject =
    samePath(userPath, projectPath) || samePath(userPath, projectNativePiPath);
  return {
    writePath: aliasesSharedProject ? getProjectPiConfigPath(cwd) : userPath,
    aliasesSharedProject,
  };
}

export function getConfigSources(overridePath?: string, cwd = process.cwd()): ConfigSourceSpec[] {
  const userPath = getPiGlobalConfigPath(overridePath);
  const globalNativePiPath = getGlobalNativePiConfigPath();
  const projectPath = getProjectConfigPath(cwd);
  const projectNativePiPath = getProjectNativePiConfigPath(cwd);
  const projectPiPath = getProjectPiConfigPath(cwd);
  const aliasesProjectConfig =
    samePath(userPath, projectPath) ||
    samePath(userPath, projectNativePiPath) ||
    samePath(userPath, projectPiPath);
  const target = getPiGlobalWriteTarget(overridePath, cwd);
  return [
    ...getGlobalConfigSources(userPath, globalNativePiPath, target, aliasesProjectConfig),
    ...getProjectConfigSources({
      globalNativePiPath,
      projectPath,
      projectNativePiPath,
      projectPiPath,
    }),
  ];
}

function getAgentsGlobalSources(userPath: string, userWritePath: string): ConfigSourceSpec[] {
  const genericGlobalPath = getGenericGlobalConfigPath();
  return getAgentsGlobalConfigPaths().flatMap((agentsPath, index) => {
    if (samePath(agentsPath, userPath) || samePath(agentsPath, genericGlobalPath)) {
      return [];
    }
    return [
      {
        id: index === 0 ? "agents-global" : "agents-nested-global",
        label: index === 0 ? "user-global .agents MCP" : "user-global .agents nested MCP",
        readPath: agentsPath,
        writePath: userWritePath,
        kind: "import",
        importKind: index === 0 ? ".agents MCP config" : ".agents/mcp MCP config",
        shared: true,
        scope: "global",
      },
    ];
  });
}

export function isHomePath(path: string): boolean {
  const home = resolve(homedir());
  return resolve(path) === home || canonicalPath(path) === canonicalPath(home);
}

export function findProjectRoots(cwd = process.cwd()): string[] {
  return memo(snapshot?.roots, cwd, walkProjectRoots);
}

function collectProjectRoots(
  start: string,
  displayByCanonical: ReadonlyMap<string, string>,
  roots: string[],
  seen: Set<string>,
): void {
  let current = start;
  while (true) {
    const key = canonicalPath(current);
    if (
      !isHomePath(current) &&
      [".git", "package.json", PROJECT_CONFIG_NAME, ".pi"].some((marker) =>
        configPathExists(join(current, marker)),
      ) &&
      !seen.has(key)
    ) {
      roots.push(displayByCanonical.get(key) ?? current);
      seen.add(key);
    }

    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
}

function walkProjectRoots(cwd: string): string[] {
  const rawStart = resolve(cwd);
  const canonicalStart = canonicalPath(cwd);
  const roots: string[] = [];
  const seen = new Set<string>();
  collectProjectRoots(
    canonicalStart,
    new Map([[canonicalPath(canonicalStart), rawStart]]),
    roots,
    seen,
  );
  if (canonicalStart !== rawStart) {
    collectProjectRoots(rawStart, new Map(), roots, seen);
  }
  return roots;
}

export function findProjectRoot(cwd = process.cwd()): string | null {
  return findProjectRoots(cwd)[0] ?? null;
}
