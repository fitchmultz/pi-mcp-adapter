import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { join as joinPosix } from "node:path/posix";
import { getAdapterPath, getAgentPath } from "./agent-dir.ts";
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
  const home = host === "remote" ? "~" : homedir();
  const joinPath = host === "remote" ? joinPosix : join;
  return {
    cursor: [joinPath(home, ".cursor", "mcp.json")],
    "claude-code": [
      joinPath(home, ".claude", "mcp.json"),
      joinPath(home, ".claude.json"),
      joinPath(home, ".claude", "claude_desktop_config.json"),
    ],
    "claude-desktop": [
      joinPath(
        host === "local" && process.platform === "win32"
          ? (process.env.APPDATA ?? join(home, "AppData", "Roaming"))
          : joinPath(home, "Library", "Application Support"),
        "Claude",
        "claude_desktop_config.json",
      ),
    ],
    codex: [joinPath(home, ".codex", "config.toml"), joinPath(home, ".codex", "config.json")],
    opencode: [joinPath(home, ".config", "opencode", "opencode.json"), "./opencode.json"],
    windsurf: [joinPath(home, ".windsurf", "mcp.json")],
    vscode: [".vscode/mcp.json"],
  };
}

export function getPiGlobalConfigPath(overridePath?: string): string {
  return overridePath !== undefined && overridePath !== ""
    ? resolve(overridePath)
    : getAdapterPath("mcp.json");
}

export function getGlobalNativePiConfigPath(): string {
  return getAgentPath("mcp.json");
}

function walkProjectConfigDirs(cwd: string): string[] {
  const start = resolve(cwd);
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

function canonicalPath(path: string): string {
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

function canonicalPathWithoutTargetRead(path: string): string {
  const resolvedPath = resolve(path);
  return resolve(canonicalPath(dirname(resolvedPath)), basename(resolvedPath));
}

export function isPathInsideProject(
  path: string,
  cwd: string,
  options?: { readonly readTarget?: boolean },
): boolean {
  const projectRoots = findProjectRoots(cwd);
  const roots = projectRoots.length > 0 ? projectRoots : fallbackProjectRoots(cwd);
  const contains = (root: string, candidate: string): boolean => {
    const pathFromRoot = relative(root, candidate);
    return (
      pathFromRoot === "" ||
      (pathFromRoot !== ".." && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot))
    );
  };
  const target =
    options?.readTarget === false ? canonicalPathWithoutTargetRead(path) : canonicalPath(path);
  return roots.some(
    (root) => contains(resolve(root), resolve(path)) || contains(canonicalPath(root), target),
  );
}

function fallbackProjectRoots(cwd: string): string[] {
  return isHomePath(cwd) ? [] : [cwd];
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
  projectPiPath: string,
  { writePath: userWritePath, aliasesSharedProject }: ReturnType<typeof getPiGlobalWriteTarget>,
): ConfigSourceSpec[] {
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
  const aliasesProject = aliasesSharedProject || samePath(userPath, projectPiPath);
  sources.push({
    id: "pi-global",
    label: "Pi global override",
    readPath: userPath,
    writePath: userWritePath,
    kind: aliasesProject ? "project" : "user",
    shared: aliasesSharedProject,
    scope: aliasesProject ? "project" : "global",
  });
  return sources;
}

function getProjectConfigSources(paths: {
  readonly userPath: string;
  readonly globalNativePiPath: string;
  readonly projectPath: string;
  readonly projectNativePiPath: string;
  readonly projectPiPath: string;
}): ConfigSourceSpec[] {
  const { userPath, globalNativePiPath, projectPath, projectNativePiPath, projectPiPath } = paths;
  const sources: ConfigSourceSpec[] = [];
  if (!samePath(projectPath, userPath)) {
    sources.push({
      id: "shared-project",
      label: "project standard MCP",
      readPath: projectPath,
      writePath: projectPiPath,
      kind: "project",
      shared: true,
      scope: "project",
    });
  }
  if (
    !samePath(projectNativePiPath, userPath) &&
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
  if (!samePath(projectPiPath, userPath) && !samePath(projectPiPath, projectPath)) {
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
  return [
    ...getGlobalConfigSources(
      userPath,
      globalNativePiPath,
      projectPiPath,
      getPiGlobalWriteTarget(overridePath, cwd),
    ),
    ...getProjectConfigSources({
      userPath,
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

function walkProjectRoots(cwd: string): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const startPaths = new Set([resolve(cwd), canonicalPath(cwd)]);

  for (const startPath of startPaths) {
    let current = startPath;
    while (true) {
      if (
        !isHomePath(current) &&
        [".git", "package.json", PROJECT_CONFIG_NAME, ".pi"].some((marker) =>
          configPathExists(join(current, marker)),
        ) &&
        !seen.has(current)
      ) {
        roots.push(current);
        seen.add(current);
      }

      const parent = dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }

  return roots;
}

export function findProjectRoot(cwd = process.cwd()): string | null {
  return findProjectRoots(cwd)[0] ?? null;
}
