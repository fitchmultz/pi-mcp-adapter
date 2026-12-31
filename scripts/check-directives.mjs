#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";
import { loadExceptionSites, resolveExceptionSite } from "./quality-exceptions.mjs";

const negativeTypeTests = new Set([
  "__tests__/catalog-metadata.test-d.ts",
  "__tests__/fixtures/published-types-consumer.test-d.mts",
  "__tests__/oauth-config.test-d.ts",
  "__tests__/protocol-config.test-d.ts",
]);
const lineBreak = /\r\n|[\n\r\u2028\u2029]/u;

/**
 * @param {string} source
 * @param {import("oxc-parser").Comment} comment
 * @param {ReturnType<typeof resolveExceptionSite>[]} sites
 * @param {Set<ReturnType<typeof resolveExceptionSite>>} usedSites
 */
function lintDirectiveFailure(source, comment, sites, usedSites) {
  const directive = comment.value
    .trim()
    .match(/^oxlint-disable-next-line ([\w-]+\/[\w-]+) -- (QX-\d+): \S.*$/u);
  const site = sites.find(
    (entry) =>
      directive !== null &&
      entry.rule === directive[1] &&
      entry.id === directive[2] &&
      /^\r?\n[\t ]*$/u.test(source.slice(comment.end, entry.start)),
  );
  if (comment.type !== "Line" || site === undefined) {
    return "lint directive is not authorized for this operation";
  }
  usedSites.add(site);
  return "";
}

/**
 * @param {string} file
 * @param {import("oxc-parser").Comment} comment
 */
function typeDirectiveFailure(file, comment) {
  const typeValue =
    comment.type === "Line"
      ? comment.value.replace(/^\/+/u, "").trim()
      : (comment.value.split(lineBreak).at(-1) ?? "").trim().replace(/^[/*]*\s*/u, "");
  if (typeValue.startsWith("@ts-ignore") || /^@ts-nocheck/iu.test(typeValue)) {
    return "TypeScript error suppression is not permitted";
  }
  if (!typeValue.startsWith("@ts-expect-error")) {
    return "";
  }
  if (!negativeTypeTests.has(file)) {
    return "negative type directives are restricted to approved type tests";
  }
  const description = typeValue.slice("@ts-expect-error".length).replace(/^:/u, "");
  if (!/^\s/u.test(description) || description.trim().length < 10) {
    return "negative type directive needs a description of at least ten characters";
  }
  return "";
}

/**
 * @param {{ file: string; source: string; comment: import("oxc-parser").Comment; sites: ReturnType<typeof resolveExceptionSite>[] }} context
 * @param {Set<ReturnType<typeof resolveExceptionSite>>} usedSites
 */
function directiveFailure(context, usedSites) {
  const value = context.comment.value.trim();
  if (/^(?:oxlint|eslint)(?:-|\s|$)/u.test(value)) {
    return lintDirectiveFailure(context.source, context.comment, context.sites, usedSites);
  }
  return typeDirectiveFailure(context.file, context.comment);
}

/**
 * @param {string} source
 * @param {import("oxc-parser").Comment} comment
 * @param {string} reason
 */
function commentLine(source, comment, reason) {
  const directiveOffset = reason.startsWith("lint")
    ? comment.value.search(/\S/u)
    : comment.value.toLowerCase().lastIndexOf("@ts-");
  return (
    source.slice(0, comment.start).split(lineBreak).length +
    comment.value.slice(0, directiveOffset).split(lineBreak).length -
    1
  );
}

/**
 * @param {string} cwd
 * @param {readonly string[] | undefined} explicitFiles
 */
function listTargetFiles(cwd, explicitFiles) {
  const raw =
    explicitFiles !== undefined
      ? [...explicitFiles]
      : execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
          cwd,
          encoding: "utf8",
        }).split("\0");
  return raw
    .filter((file) => /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file) && existsSync(join(cwd, file)))
    .sort();
}

/**
 * @param {{
 *   cwd: string;
 *   file: string;
 *   inventory: ReturnType<typeof loadExceptionSites>;
 *   usedSites: Set<ReturnType<typeof resolveExceptionSite>>;
 *   errors: string[];
 * }} input
 */
function checkFile(input) {
  const { cwd, file, inventory, usedSites, errors } = input;
  const source = readFileSync(join(cwd, file), "utf8");
  const parsed = parseSync(file, source);
  for (const error of parsed.errors) {
    errors.push(`${file}: parse error: ${error.message}`);
  }
  /** @type {ReturnType<typeof resolveExceptionSite>[]} */
  const sites = [];
  for (const entry of inventory.filter((item) => item.file === file)) {
    try {
      sites.push(resolveExceptionSite(entry, parsed.program, source));
    } catch (error) {
      errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const comment of parsed.comments) {
    const reason = directiveFailure({ file, source, comment, sites }, usedSites);
    if (reason !== "") {
      errors.push(`${file}:${commentLine(source, comment, reason)}: ${reason}`);
    }
  }
  for (const site of sites) {
    if (!usedSites.has(site)) {
      errors.push(`${file}: unused exception site ${site.id} ${site.rule}`);
    }
  }
}

/**
 * @param {{ cwd?: string; files?: readonly string[] }} [options]
 * @returns {{ status: number; stderr: string }}
 */
export function checkDirectives(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  let inventory;
  try {
    inventory = loadExceptionSites(cwd);
  } catch (error) {
    return { status: 1, stderr: `${error instanceof Error ? error.message : String(error)}\n` };
  }
  /** @type {Set<ReturnType<typeof resolveExceptionSite>>} */
  const usedSites = new Set();
  /** @type {string[]} */
  const errors = [];
  const files = listTargetFiles(cwd, options.files);
  for (const file of files) {
    checkFile({ cwd, file, inventory, usedSites, errors });
  }
  for (const site of inventory) {
    if (!files.includes(site.file)) {
      errors.push(`${site.file}: exception file is absent from maintained source`);
    }
  }
  return {
    status: errors.length > 0 ? 1 : 0,
    stderr: errors.length > 0 ? `${errors.join("\n")}\n` : "",
  };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkDirectives();
  if (result.stderr !== "") {
    process.stderr.write(result.stderr);
  }
  if (result.status !== 0) {
    process.exitCode = result.status;
  }
}
