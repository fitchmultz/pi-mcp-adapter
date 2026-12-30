#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { parse as parseJsonc } from "jsonc-parser";

function resolveHome() {
  return path.resolve(os.homedir());
}

/** @param {string} input @param {string} home @returns {string} */
function expandHome(input, home) {
  if (input === "~") {
    return home;
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.resolve(home, input.slice(2));
  }
  return path.resolve(input);
}

/** @param {string} home */
function resolveAgentDir(home) {
  const configuredAgentDir = process.env["PI_CODING_AGENT_DIR"]?.trim() ?? "";
  return configuredAgentDir !== ""
    ? expandHome(configuredAgentDir, home)
    : path.join(home, ".pi", "agent");
}

const PROJECT_DISCOVERY_MARKERS = [".mcp.json", ".pi/mcp.json", ".pi/fitch-mcp-adapter/mcp.json"];

/** @param {string} resolved */
function canonicalPath(resolved) {
  let ancestor = resolved;
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) {
      return resolved;
    }
    ancestor = parent;
  }
  try {
    return path.resolve(fs.realpathSync(ancestor), path.relative(ancestor, resolved));
  } catch {
    return resolved;
  }
}

/** @param {string} start @param {(dir: string) => boolean} isHome */
function walkConfigAncestry(start, isHome) {
  const dirs = [];
  let dir = start;
  while (!isHome(dir)) {
    dirs.push(dir);
    if (fs.existsSync(path.join(dir, ".git"))) {
      return dirs;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return [start];
}

/** @param {string} cwd @param {string} home */
function walkProjectDirs(cwd, home) {
  const rawStart = path.resolve(cwd);
  const canonicalStart = canonicalPath(rawStart);
  const canonicalHome = canonicalPath(home);
  /** @param {string} dir */
  const isHome = (dir) => dir === home || canonicalPath(dir) === canonicalHome;
  const canonicalDirs = walkConfigAncestry(canonicalStart, isHome);
  if (rawStart === canonicalStart) {
    return canonicalDirs;
  }
  /** @type {Map<string, string>} */
  const rawByCanonical = new Map();
  for (const dir of walkConfigAncestry(rawStart, isHome)) {
    const key = canonicalPath(dir);
    if (!rawByCanonical.has(key)) {
      rawByCanonical.set(key, dir);
    }
  }
  // Search the physical checkout, retaining the original spelling for directories shared by both walks.
  return canonicalDirs.map((dir) => rawByCanonical.get(dir) ?? dir);
}

/** @param {string[]} dirs @param {string} projectRoot @param {string} relativePath */
function resolveProjectDiscoveryPath(dirs, projectRoot, relativePath) {
  const existing = dirs.find((dir) => fs.existsSync(path.join(dir, relativePath)));
  return path.join(existing ?? projectRoot, relativePath);
}

/** @param {string} cwd */
function getDiscoveryPaths(cwd) {
  const home = resolveHome();
  const agentDir = resolveAgentDir(home);
  const dirs = walkProjectDirs(cwd, home);
  const projectRoot =
    dirs.find((dir) => PROJECT_DISCOVERY_MARKERS.some((m) => fs.existsSync(path.join(dir, m)))) ??
    dirs.find((dir) => fs.existsSync(path.join(dir, ".git"))) ??
    dirs[0] ??
    path.resolve(cwd);
  return {
    "User-global native Pi MCP": path.join(agentDir, "mcp.json"),
    "User-global standard MCP": path.join(home, ".config", "mcp", "mcp.json"),
    "User-global .agents MCP": path.join(home, ".agents", "mcp.json"),
    "User-global .agents nested MCP": path.join(home, ".agents", "mcp", "mcp.json"),
    "Pi global override": path.join(agentDir, "fitch-mcp-adapter", "mcp.json"),
    "Project native Pi MCP": resolveProjectDiscoveryPath(dirs, projectRoot, ".pi/mcp.json"),
    "Project standard MCP": resolveProjectDiscoveryPath(dirs, projectRoot, ".mcp.json"),
    "Project Pi override": resolveProjectDiscoveryPath(
      dirs,
      projectRoot,
      ".pi/fitch-mcp-adapter/mcp.json",
    ),
  };
}

const NPX_INIT = "npx --package @fitchmultz/pi-mcp-adapter fitch-mcp-adapter init";

function printHelp(log = console.log) {
  log("Fitch MCP Adapter helper\n");
  log("Install the package with:");
  log("  pi install npm:@fitchmultz/pi-mcp-adapter\n");
  log("Preview missing host config imports, then add them to Pi:");
  log(`  ${NPX_INIT} --dry-run`);
  log(`  ${NPX_INIT}\n`);
  log("With a global npm install, use fitch-mcp-adapter init instead.\n");
  log("Options:");
  log("  --dry-run                Preview changes without writing config.");
  log("  --discover-host-configs  Add missing explicit imports and enable fallback discovery.");
  log('For fallback discovery alone, set settings.hostConfigDiscovery to "on" in the Pi config.');
}

// Init edits only imports and the discovery setting. Keep other config values
// intact; full server validation belongs to the runtime config loader. Object
// schemas return a copy that omits an own "__proto__" key, so init keeps the
// parsed objects themselves and edits JSONC through jsonc-parser.

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isJsonObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @typedef {{
 *   [key: string]: unknown;
 *   mcpServers: Record<string, unknown>;
 *   imports?: string[] | undefined;
 *   settings?: Record<string, unknown> | null | undefined;
 * }} PiConfig
 * @typedef {{ kind: string; paths: string[] }} AvailableImport
 * @typedef {{
 *   additions: string[];
 *   setDiscovery: boolean;
 *   existingImportCount: number;
 * }} PiConfigEdit
 */

/** @param {Record<string, unknown>} raw @param {string} filePath @returns {PiConfig} */
function normalizePiConfig(raw, filePath) {
  const rawSettings = raw["settings"];
  /** @type {Record<string, unknown> | null | undefined} */
  let settings;
  if (rawSettings === undefined || rawSettings === null) {
    settings = rawSettings;
  } else if (isJsonObject(rawSettings)) {
    settings = rawSettings;
  } else {
    throw new Error(`Invalid MCP config at ${filePath}: settings must be an object`);
  }
  const selectedServers = raw["mcpServers"] !== undefined ? raw["mcpServers"] : raw["mcp-servers"];
  const rawServers = selectedServers !== undefined ? selectedServers : {};
  if (!isJsonObject(rawServers)) {
    throw new Error(`Invalid MCP config at ${filePath}: mcpServers must be an object`);
  }
  const normalized = { ...raw };
  delete normalized["mcp-servers"];
  const rawImports = raw["imports"];
  /** @type {string[] | undefined} */
  let imports;
  if (Array.isArray(rawImports)) {
    imports = rawImports.filter((value) => typeof value === "string");
  }
  return {
    ...normalized,
    mcpServers: rawServers,
    imports,
    settings,
  };
}

/**
 * @param {Record<string, unknown>} raw
 * @param {string} filePath
 * @param {string[]} additions
 * @param {boolean} setDiscovery
 * @returns {{
 *   nextRaw: Record<string, unknown>;
 *   edits: Array<{ path: Array<string | number>; value: unknown; isArrayInsertion?: boolean }>;
 * }}
 */
function buildPiConfigUpdate(raw, filePath, additions, setDiscovery) {
  /** @type {Array<{ path: Array<string | number>; value: unknown; isArrayInsertion?: boolean }>} */
  const edits = [];
  let nextRaw = raw;
  if (setDiscovery) {
    const settings = raw["settings"];
    const settingsObject = isJsonObject(settings);
    nextRaw = {
      ...nextRaw,
      settings: settingsObject
        ? { ...settings, hostConfigDiscovery: "on" }
        : { hostConfigDiscovery: "on" },
    };
    edits.push(
      settingsObject
        ? { path: ["settings", "hostConfigDiscovery"], value: "on" }
        : { path: ["settings"], value: { hostConfigDiscovery: "on" } },
    );
  }
  if (additions.length > 0) {
    const rawImports = raw["imports"];
    if (rawImports !== undefined && !Array.isArray(rawImports)) {
      throw new Error(
        `Cannot add host imports to MCP config at ${filePath}: existing imports is not an array`,
      );
    }
    /** @type {unknown[]} */
    const existingImports = Array.isArray(rawImports) ? rawImports : [];
    nextRaw = { ...nextRaw, imports: [...existingImports, ...additions] };
    let index = existingImports.length;
    for (const addition of additions) {
      edits.push({ path: ["imports", index], value: addition, isArrayInsertion: true });
      index++;
    }
  }
  return { nextRaw, edits };
}

/** @param {string} text @param {PiConfigEdit} edit */
function verifyPiConfigEdit(text, edit) {
  /** @type {unknown} */
  const parsed = parseJsonc(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text, undefined, {
    allowTrailingComma: true,
  });
  if (!isJsonObject(parsed)) {
    throw new Error("Failed to update MCP config: edited config is not a JSON object");
  }
  if (edit.additions.length > 0) {
    const imports = parsed["imports"];
    if (!Array.isArray(imports)) {
      throw new Error("Failed to update MCP config: imports were not updated");
    }
    for (let index = 0; index < edit.additions.length; index++) {
      if (imports[edit.existingImportCount + index] !== edit.additions[index]) {
        throw new Error("Failed to update MCP config: imports were not updated");
      }
    }
  }
  if (edit.setDiscovery) {
    const settings = parsed["settings"];
    if (!isJsonObject(settings) || settings["hostConfigDiscovery"] !== "on") {
      throw new Error("Failed to update MCP config: host config discovery was not enabled");
    }
  }
}

/**
 * @param {(line: string) => void} log
 * @param {AvailableImport[]} imports
 * @param {ReturnType<typeof getDiscoveryPaths>} paths
 */
function printDiscovery(log, imports, paths) {
  log("Config discovery:\n");

  for (const [label, filePath] of Object.entries(paths)) {
    const prefix = fs.existsSync(filePath) ? "✓" : "-";
    log(`${prefix} ${label}: ${filePath}`);
  }

  log("\nCompatibility imports:\n");
  if (imports.length === 0) {
    log("- No host-specific MCP configs detected");
    return;
  }

  for (const entry of imports) {
    for (const source of entry.paths) {
      log(`✓ ${entry.kind}: ${source}`);
    }
  }
}

/** @param {string[]} argv @param {(line: string) => void} [log] */
async function runInit(argv, log = console.log) {
  const dryRun = argv.includes("--dry-run");
  const discoverHostConfigs = argv.includes("--discover-host-configs");
  const {
    findAvailableImports,
    withConfigWrite,
    readRawConfigSource,
    previewRawConfigUpdate,
    writeRawConfigText,
  } = await import("./dist/config-file.js");
  const cwd = process.cwd();
  const paths = getDiscoveryPaths(cwd);
  const piConfigPath = paths["Pi global override"];
  const foundImports = findAvailableImports(cwd);
  const existingConfig = normalizePiConfig(readRawConfigSource(piConfigPath).raw, piConfigPath);
  const existingImports = new Set(existingConfig.imports);
  const importsToAdd = foundImports
    .map((entry) => entry.kind)
    .filter((kind) => !existingImports.has(kind));

  printDiscovery(log, foundImports, paths);

  const discoverySettingChanged =
    discoverHostConfigs && existingConfig.settings?.["hostConfigDiscovery"] !== "on";
  if (importsToAdd.length === 0 && !discoverySettingChanged) {
    log("\nNo Pi config changes needed.");
    log(
      "Standard MCP configs are discovered automatically, and host-specific imports are already configured or unavailable.",
    );
    return 0;
  }

  if (importsToAdd.length > 0) {
    log(`\nDetected host configs to import into Pi: ${importsToAdd.join(", ")}`);
  }
  if (discoverySettingChanged) {
    log(
      "Opting in to host-specific fallback discovery in addition to any explicit imports. Standard and Pi-owned configs take precedence over fallback results.",
    );
  }

  if (dryRun) {
    log(`Dry run: would update ${piConfigPath}`);
    return 0;
  }

  const writeState = { updated: false, enabledDiscovery: false };
  withConfigWrite(piConfigPath, () => {
    const source = readRawConfigSource(piConfigPath);
    const current = normalizePiConfig(source.raw, piConfigPath);
    const currentImports = new Set(current.imports);
    const additions = foundImports
      .map((entry) => entry.kind)
      .filter((kind) => !currentImports.has(kind));
    const setDiscovery = discoverHostConfigs && current.settings?.["hostConfigDiscovery"] !== "on";
    if (additions.length === 0 && !setDiscovery) {
      return;
    }
    const update = buildPiConfigUpdate(source.raw, piConfigPath, additions, setDiscovery);
    const nextRaw = source.existed ? update.nextRaw : { mcpServers: {}, ...update.nextRaw };
    const preview = previewRawConfigUpdate(piConfigPath, source, nextRaw, update.edits);
    if (!preview.changed) {
      return;
    }
    verifyPiConfigEdit(preview.afterText, {
      additions,
      setDiscovery,
      existingImportCount: Array.isArray(source.raw["imports"]) ? source.raw["imports"].length : 0,
    });
    writeRawConfigText(piConfigPath, preview.afterText);
    writeState.updated = true;
    writeState.enabledDiscovery = setDiscovery;
  });
  if (!writeState.updated) {
    log("\nNo Pi config changes needed.");
    log(
      "Standard MCP configs are discovered automatically, and host-specific imports are already configured or unavailable.",
    );
    return 0;
  }
  log(`Updated ${piConfigPath}`);
  log(
    "Pi will now keep reading standard MCP configs automatically, while these imports cover host-specific config formats.",
  );
  if (writeState.enabledDiscovery) {
    log(
      "Host config discovery is explicit and does not write to or execute commands from external host files.",
    );
  }
  return 0;
}

/**
 * @param {string[]} [argv]
 * @param {(line: string) => void} [log]
 * @param {(line: string) => void} [error]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2), log = console.log, error = console.error) {
  const [command = "", ...rest] = argv;

  switch (command) {
    case "":
    case "help":
    case "--help":
    case "-h":
      printHelp(log);
      return 0;
    case "install":
      error("The custom downloader has been retired.");
      error(
        `Use \`pi install npm:@fitchmultz/pi-mcp-adapter\` instead, then preview imports with \`${NPX_INIT} --dry-run\`.`,
      );
      return 1;
    case "init":
      if (rest.includes("--help") || rest.includes("-h")) {
        printHelp(log);
        return 0;
      }
      {
        const unknownOption = rest.find(
          (arg) => arg !== "--dry-run" && arg !== "--discover-host-configs",
        );
        if (unknownOption !== undefined) {
          error(`Unknown init option: ${unknownOption}`);
          return 1;
        }
      }
      return runInit(rest, log);
    default:
      error(`Unknown command: ${command}`);
      printHelp(log);
      return 1;
  }
}

const entrypoint = process.argv[1] ?? "";
let resolvedEntrypoint;
try {
  resolvedEntrypoint = entrypoint !== "" ? fs.realpathSync(entrypoint) : undefined;
} catch {
  resolvedEntrypoint = undefined;
}
const isEntrypoint =
  resolvedEntrypoint !== undefined && import.meta.url === pathToFileURL(resolvedEntrypoint).href;

if (isEntrypoint) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((/** @type {unknown} */ err) => {
      console.error(`\nHelper failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
