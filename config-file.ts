import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  statSync,
  chmodSync,
  renameSync,
  realpathSync,
  unlinkSync,
  lstatSync,
  readlinkSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, relative, resolve } from "node:path";
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  modify,
  parseTree,
  type Edit,
  type JSONPath,
} from "jsonc-parser";
import { parseJsonConfig } from "./config-imports.ts";
import { isConfigObject } from "./config-validation.ts";
import type { ConfigWritePreview } from "./config-contracts.ts";
import { withStorageLock } from "./storage-lock.ts";

export { findAvailableImports } from "./config-imports.ts";

function resolveConfigWriteTarget(filePath: string): string {
  let current = resolve(filePath);
  const seen = new Set<string>();
  while (true) {
    try {
      return realpathSync(current);
    } catch {
      // Missing targets and dangling symlinks need their link text resolved below.
    }
    if (seen.has(current)) {
      return current;
    }
    seen.add(current);
    let stats;
    try {
      stats = lstatSync(current);
    } catch {
      break;
    }
    if (!stats.isSymbolicLink()) {
      break;
    }
    try {
      current = resolve(realpathSync(dirname(current)), readlinkSync(current, "utf-8"));
    } catch {
      break;
    }
  }
  let ancestor = dirname(current);
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) {
      return resolve(current);
    }
    ancestor = parent;
  }
  try {
    return resolve(realpathSync(ancestor), relative(ancestor, current));
  } catch {
    return resolve(current);
  }
}

/** Hold the same persistent lock across every read, merge and replacement of a config file. */
export function withConfigWrite<T>(filePath: string, operation: () => T): T {
  const targetPath = resolveConfigWriteTarget(filePath);
  return withStorageLock(`${targetPath}.lock.sqlite`, operation);
}

function serializeRawConfig(raw: Record<string, unknown>): string {
  return `${JSON.stringify(raw, null, 2)}\n`;
}

function longestCommonSubsequences(before: string[], after: string[]): number[][] {
  const lcs = Array.from({ length: before.length + 1 }, () =>
    Array<number>(after.length + 1).fill(0),
  );
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      const row = lcs[i];
      const nextRow = lcs[i + 1];
      if (!row || !nextRow) {
        continue;
      }
      row[j] =
        before[i] === after[j]
          ? (nextRow[j + 1] ?? 0) + 1
          : Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  return lcs;
}

function preferAddedLine(lcs: number[][], i: number, j: number, rowCount: number): boolean {
  return i === rowCount || (lcs[i]?.[j + 1] ?? 0) >= (lcs[i + 1]?.[j] ?? 0);
}

function buildUnifiedDiff(beforeText: string, afterText: string): string {
  if (beforeText === afterText) {
    return "(no changes)";
  }
  const before = beforeText.split("\n");
  const after = afterText.split("\n");
  const lcs = longestCommonSubsequences(before, after);
  const lines = ["--- before", "+++ after"];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      lines.push(`  ${String(before[i])}`);
      i++;
      j++;
    } else if (j < after.length && preferAddedLine(lcs, i, j, before.length)) {
      lines.push(`+ ${String(after[j])}`);
      j++;
    } else if (i < before.length) {
      lines.push(`- ${String(before[i])}`);
      i++;
    }
  }
  return lines.join("\n");
}

export function buildConfigWritePreview(
  filePath: string,
  nextRaw: Record<string, unknown>,
): ConfigWritePreview {
  const source = readRawConfigSource(filePath);
  if (source.existed && JSON.stringify(source.raw) === JSON.stringify(nextRaw)) {
    return textWritePreview(filePath, true, source.text, source.text);
  }
  const afterText = serializeRawConfig(nextRaw);
  return textWritePreview(filePath, source.existed, source.text, afterText);
}

function textWritePreview(
  filePath: string,
  existed: boolean,
  beforeText: string,
  afterText: string,
): ConfigWritePreview {
  const changed = beforeText !== afterText;
  return {
    path: filePath,
    existed,
    changed,
    beforeText,
    afterText,
    diffText: buildUnifiedDiff(beforeText, changed ? afterText : beforeText),
  };
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function readConfigFileText(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf-8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined;
    }
    throw new Error(
      `Cannot read MCP config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

export function readRawConfigObject(filePath: string, rawText?: string): Record<string, unknown> {
  const text = rawText ?? readConfigFileText(filePath);
  if (text === undefined) {
    return {};
  }

  let raw: unknown;
  try {
    raw = parseJsonConfig(text);
  } catch (error) {
    throw new Error(
      `Cannot read MCP config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!isConfigObject(raw)) {
    throw new Error(`Invalid MCP config at ${filePath}: expected an object`);
  }
  return raw;
}

export interface RawConfigSource {
  readonly existed: boolean;
  readonly text: string;
  readonly raw: Record<string, unknown>;
}

export interface RawConfigEdit {
  readonly path: JSONPath;
  readonly value: unknown;
  readonly isArrayInsertion?: boolean;
}

function configModificationOptions(content: string) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const match = /(?:^|\n)([ \t]+)\S/.exec(content);
  const indent = match?.[1] ?? "  ";
  return indent.includes("\t")
    ? { formattingOptions: { insertSpaces: false, tabSize: 2, eol } }
    : { formattingOptions: { insertSpaces: true, tabSize: Math.max(1, indent.length), eol } };
}

export function readRawConfigSource(filePath: string): RawConfigSource {
  const text = readConfigFileText(filePath);
  if (text === undefined) {
    return { existed: false, text: "", raw: {} };
  }
  return { existed: true, text, raw: readRawConfigObject(filePath, text) };
}

// modify() drops leading comments and leaves a dangling comma when removing an object property.
function propertyDeletion(text: string, path: JSONPath): Edit[] | undefined {
  const root = parseTree(text, [], { allowTrailingComma: true });
  const property = root && findNodeAtLocation(root, path)?.parent;
  if (property?.type !== "property" || property.parent?.type !== "object") {
    return undefined;
  }
  const { offset, length } = property;
  const edits = [{ offset, length, content: "" }];
  const scanner = createScanner(text, true);
  scanner.setPosition(offset + length);
  scanner.scan();
  const comma = scanner.getTokenOffset();
  if (text[comma] === ",") {
    edits.push({ offset: comma, length: 1, content: "" });
    return edits;
  }
  const siblings = property.parent.children;
  const index = siblings?.indexOf(property) ?? -1;
  const previous = index > 0 ? siblings?.[index - 1] : undefined;
  if (previous) {
    scanner.setPosition(previous.offset + previous.length);
    scanner.scan();
    const previousComma = scanner.getTokenOffset();
    if (text[previousComma] === ",") {
      edits.push({ offset: previousComma, length: 1, content: "" });
    }
  }
  return edits;
}

function modifiedConfigText(
  source: RawConfigSource,
  nextRaw: Record<string, unknown>,
  edits: readonly RawConfigEdit[],
): string {
  if (source.existed && JSON.stringify(source.raw) === JSON.stringify(nextRaw)) {
    return source.text;
  }
  if (!source.existed || source.text.trim() === "" || edits.length === 0) {
    return serializeRawConfig(nextRaw);
  }
  const bom = source.text.startsWith("\ufeff") ? "\ufeff" : "";
  const content = bom === "" ? source.text : source.text.slice(1);
  const options = configModificationOptions(content);
  let text = content;
  for (const edit of edits) {
    const deletion = edit.value === undefined ? propertyDeletion(text, edit.path) : undefined;
    text = applyEdits(
      text,
      deletion ??
        modify(text, edit.path, edit.value, {
          ...options,
          ...(edit.isArrayInsertion === true ? { isArrayInsertion: true } : {}),
        }),
    );
  }
  if (!text.endsWith("\n")) {
    text += options.formattingOptions.eol;
  }
  return `${bom}${text}`;
}

export function previewRawConfigUpdate(
  filePath: string,
  source: RawConfigSource,
  nextRaw: Record<string, unknown>,
  edits: readonly RawConfigEdit[],
): ConfigWritePreview {
  const afterText = modifiedConfigText(source, nextRaw, edits);
  return textWritePreview(filePath, source.existed, source.text, afterText);
}

export function writeRawConfigUpdate(
  filePath: string,
  source: RawConfigSource,
  nextRaw: Record<string, unknown>,
  edits: readonly RawConfigEdit[],
): void {
  const afterText = modifiedConfigText(source, nextRaw, edits);
  if (source.existed && afterText === source.text) {
    return;
  }
  writeRawConfigText(filePath, afterText);
}

export function writeRawConfigText(filePath: string, text: string): void {
  const targetPath = resolveConfigWriteTarget(filePath);
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const existingMode = existsSync(targetPath) ? statSync(targetPath).mode & 0o7777 : undefined;
  const targetMode = existingMode ?? 0o600;
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, text, {
      encoding: "utf-8",
      mode: targetMode,
      flag: "wx",
    });
    if (process.platform !== "win32") {
      chmodSync(tmpPath, targetMode);
    }
    renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Preserve the original write or rename error.
    }
    throw error;
  }
}

/** Scaffold a new file without replacing a config created since setup discovery. */
export function createRawConfigObject(filePath: string, raw: Record<string, unknown>): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, serializeRawConfig(raw), {
    encoding: "utf-8",
    mode: 0o600,
    flag: "wx",
  });
  if (process.platform !== "win32") {
    chmodSync(filePath, 0o600);
  }
}

export function getServersObject(
  raw: Record<string, unknown>,
  filePath: string,
): Record<string, unknown> {
  const selected = raw.mcpServers;
  const existing = selected === undefined ? {} : selected;
  if (!isConfigObject(existing)) {
    throw new Error(`Invalid MCP config at ${filePath}: mcpServers must be an object`);
  }
  return existing;
}

export function withServersObject(
  raw: Record<string, unknown>,
  servers: Record<string, unknown>,
): Record<string, unknown> {
  return { ...raw, mcpServers: servers };
}
