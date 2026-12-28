import { readFile, writeFile, rename, chmod, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  getNodeValue,
  modify,
  parseTree,
  printParseErrorCode,
} from "jsonc-parser";
import { chmodSync, lstatSync, mkdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** @param {unknown} error @returns {boolean} */
export function isMissingFileError(error) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function getAgentDir() {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim() ?? "";
  if (configured === "") {
    return path.join(homedir(), ".pi", "agent");
  }
  if (configured === "~") {
    return homedir();
  }
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return path.resolve(homedir(), configured.slice(2));
  }
  return path.resolve(configured);
}

/** @param {string} filePath @returns {string} */
function resolvePath(filePath) {
  const resolved = path.resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }
  if (lstatSync(resolved, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
    return resolvePath(path.resolve(path.dirname(resolved), readlinkSync(resolved)));
  }
  return resolved;
}

const root = fileURLToPath(new URL("../", import.meta.url));
export const distServer = path.join(root, "dist", "server.js");
const configPath = path.join(getAgentDir(), "fitch-mcp-adapter", "mcp.json");
export const serverName = "interactive-visualizer";

/** @returns {string} */
export function getConfigPath() {
  return resolvePath(configPath);
}

/** @param {string} [targetPath] @returns {boolean} */
export function configFileExists(targetPath = getConfigPath()) {
  try {
    statSync(targetPath);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * The example is independently runnable, so it uses native SQLite rather than importing
 * the adapter. Its sidecar matches the adapter's persistent config-writer lock.
 * @param {(targetPath: string) => Promise<void>} operation
 */
export async function mutateConfig(operation) {
  const targetPath = getConfigPath();
  mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const lockPath = `${targetPath}.lock.sqlite`;
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const database = new DatabaseSync(lockPath);
  try {
    chmodSync(lockPath, 0o600);
    database.exec("BEGIN EXCLUSIVE");
    await operation(targetPath);
  } finally {
    database.close();
  }
}

/**
 * @param {string} text
 * @param {import("jsonc-parser").Node} node
 * @returns {number | undefined}
 */
function commaAfter(text, node) {
  const scanner = createScanner(text, true);
  scanner.setPosition(node.offset + node.length);
  scanner.scan();
  const offset = scanner.getTokenOffset();
  return text[offset] === "," ? offset : undefined;
}

/**
 * @param {string} text
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function isWhitespaceOnly(text, start, end) {
  return text.slice(start, end).trim() === "";
}

/**
 * @param {string} text
 * @param {import("jsonc-parser").Node} property
 * @param {number} comma
 * @param {import("jsonc-parser").Node | undefined} next
 * @returns {import("jsonc-parser").Edit[]}
 */
function followingCommaDeletion(text, property, comma, next) {
  const end = property.offset + property.length;
  if (!isWhitespaceOnly(text, end, comma)) {
    return [
      { offset: property.offset, length: property.length, content: "" },
      { offset: comma, length: 1, content: "" },
    ];
  }
  if (next && isWhitespaceOnly(text, comma + 1, next.offset)) {
    return [{ offset: property.offset, length: next.offset - property.offset, content: "" }];
  }
  return [{ offset: property.offset, length: comma + 1 - property.offset, content: "" }];
}

/**
 * @param {string} text
 * @param {import("jsonc-parser").Node} property
 * @returns {import("jsonc-parser").Edit[]}
 */
function propertyDeletionEdits(text, property) {
  const siblings = property.parent?.children ?? [];
  const index = siblings.indexOf(property);
  const followingComma = commaAfter(text, property);
  if (followingComma !== undefined) {
    return followingCommaDeletion(
      text,
      property,
      followingComma,
      index >= 0 ? siblings[index + 1] : undefined,
    );
  }
  const previous = siblings[index - 1];
  const precedingComma = previous ? commaAfter(text, previous) : undefined;
  if (precedingComma === undefined) {
    return [{ offset: property.offset, length: property.length, content: "" }];
  }
  if (isWhitespaceOnly(text, precedingComma + 1, property.offset)) {
    return [
      {
        offset: precedingComma,
        length: property.offset + property.length - precedingComma,
        content: "",
      },
    ];
  }
  return [
    { offset: precedingComma, length: 1, content: "" },
    { offset: property.offset, length: property.length, content: "" },
  ];
}

/**
 * @typedef {{ text: string, tree: import("jsonc-parser").Node, servers: Record<string, unknown> | null | undefined }} ConfigSource
 * @param {ConfigSource | undefined} source
 * @param {Record<string, unknown>} [entry]
 */
function updatedConfig(source, entry) {
  const text = source?.text ?? "";
  const servers = source?.servers;
  const key = ["mcpServers", serverName];
  // modify() drops adjacent comments and reformats when removing a property.
  if (source && entry === undefined) {
    const property = findNodeAtLocation(source.tree, key)?.parent;
    if (property) {
      return applyEdits(text, propertyDeletionEdits(text, property));
    }
  }
  const edits = modify(
    text,
    servers ? key : ["mcpServers"],
    servers ? entry : { [serverName]: entry },
    {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
        eol: text.includes("\r\n") ? "\r\n" : "\n",
      },
    },
  );
  return applyEdits(text, edits);
}

/**
 * @param {string} targetPath
 * @param {ConfigSource | undefined} source
 * @param {Record<string, unknown>} [entry]
 */
export async function writeConfig(targetPath, source, entry) {
  const updated = updatedConfig(source, entry);
  if (updated === source?.text) {
    return;
  }
  const mode = source ? statSync(targetPath).mode & 0o7777 : 0o600;
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, updated.endsWith("\n") ? updated : `${updated}\n`, {
      mode,
      flag: "wx",
    });
    await chmod(tmpPath, mode);
    await rename(tmpPath, targetPath);
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch {
      // Preserve the original write or rename failure.
    }
    throw error;
  }
}

/** @param {unknown} error @returns {string} */
function formatCliError(error) {
  if (!(error instanceof Error)) {
    return String(error);
  }
  return error.name === "Error" ? error.message : `${error.name}: ${error.message}`;
}

/**
 * @param {() => Promise<void>} operation
 * @param {(error: unknown) => boolean} [handleError]
 */
export async function runCli(operation, handleError) {
  try {
    await operation();
  } catch (error) {
    if (handleError?.(error) === true) {
      return;
    }
    console.error(formatCliError(error));
    process.exitCode = 1;
  }
}

// These commands own one entry, not validation of unrelated server definitions.
// Keep own "__proto__" keys when deciding whether the server map is empty.
const jsonObjectSchema = z.looseObject({});
const serversFieldSchema = z.object({ mcpServers: z.record(z.string(), z.unknown()).nullish() });
const installedEntrySchema = z.looseObject({
  command: z.string().min(1),
  args: z.tuple([z.string()]).rest(z.unknown()),
});

/** @param {unknown} entry @returns {boolean} */
export function isInstalledExample(entry) {
  const parsed = installedEntrySchema.safeParse(entry);
  if (!parsed.success) {
    return false;
  }
  const scriptPath = parsed.data.args[0];
  return path.isAbsolute(scriptPath) && resolvePath(scriptPath) === resolvePath(distServer);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isJsonObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {string} targetPath @returns {Promise<ConfigSource | undefined>} */
export async function loadConfig(targetPath) {
  try {
    const raw = await readFile(targetPath, "utf-8");
    const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
    /** @type {import("jsonc-parser").ParseError[]} */
    const errors = [];
    const tree = parseTree(text, errors, { allowTrailingComma: true });
    const first = errors[0];
    if (first || !tree) {
      throw new SyntaxError(
        first ? `${printParseErrorCode(first.error)} at offset ${first.offset}` : "Missing config",
      );
    }
    /** @type {unknown} */
    const parsed = getNodeValue(tree);
    const config = isJsonObject(parsed) ? parsed : jsonObjectSchema.parse(parsed);
    const { mcpServers } = config;
    return {
      text,
      tree,
      servers:
        mcpServers === undefined || mcpServers === null || isJsonObject(mcpServers)
          ? mcpServers
          : serversFieldSchema.parse(config).mcpServers,
    };
  } catch (error) {
    if (isMissingFileError(error)) {
      return;
    }
    throw error;
  }
}
