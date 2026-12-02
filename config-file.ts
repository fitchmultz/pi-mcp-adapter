import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  statSync,
  chmodSync,
  renameSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { parseJsonConfig } from "./config-imports.ts";
import { isConfigObject } from "./config-validation.ts";
import type { ConfigWritePreview } from "./config-contracts.ts";
import { withStorageLock } from "./storage-lock.ts";

/** Hold the same persistent lock across every read, merge and replacement of a config file. */
export function withConfigWrite<T>(filePath: string, operation: () => T): T {
  return withStorageLock(`${resolve(filePath)}.lock.sqlite`, operation);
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
  const existed = existsSync(filePath);
  const beforeRaw = readRawConfigObject(filePath);
  const beforeText = existed ? serializeRawConfig(beforeRaw) : "";
  const afterText = serializeRawConfig(nextRaw);
  return {
    path: filePath,
    existed,
    changed: beforeText !== afterText,
    beforeText,
    afterText,
    diffText: buildUnifiedDiff(beforeText, afterText),
  };
}

export function readRawConfigObject(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) {
    return {};
  }

  let raw: unknown;
  try {
    raw = parseJsonConfig(readFileSync(filePath, "utf-8"));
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

export function writeRawConfigObject(filePath: string, raw: Record<string, unknown>): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const existingMode = existsSync(filePath) ? statSync(filePath).mode & 0o7777 : undefined;
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(raw, null, 2)}\n`, {
    encoding: "utf-8",
    mode: existingMode ?? 0o666,
    flag: "wx",
  });
  if (existingMode !== undefined) {
    chmodSync(tmpPath, existingMode);
  }
  renameSync(tmpPath, filePath);
}

/** Scaffold a new file without replacing a config created since setup discovery. */
export function createRawConfigObject(filePath: string, raw: Record<string, unknown>): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, serializeRawConfig(raw), { encoding: "utf-8", flag: "wx" });
}

export function getServersObject(
  raw: Record<string, unknown>,
  filePath: string,
): Record<string, unknown> {
  const selected = raw[getServersKey(raw)];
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
  const updated: Record<string, unknown> = { ...raw, mcpServers: servers };
  delete updated["mcp-servers"];
  return updated;
}

export function getServersKey(raw: Record<string, unknown>): "mcpServers" | "mcp-servers" {
  if (raw.mcpServers !== undefined) {
    return "mcpServers";
  }
  if (raw["mcp-servers"] !== undefined) {
    return "mcp-servers";
  }
  return "mcpServers";
}
