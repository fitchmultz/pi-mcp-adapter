#!/usr/bin/env node
import { readFileSync } from "node:fs";

const LOCKFILES = ["package-lock.json", "examples/interactive-visualizer/package-lock.json"];

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} file
 * @returns {unknown}
 */
function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/**
 * @param {string} file
 * @param {string} location
 * @param {unknown} resolved
 */
function assertRegistryUrl(file, location, resolved) {
  if (typeof resolved !== "string") {
    throw new Error(`${file}: ${location} resolved must be a string`);
  }
  const url = new URL(resolved);
  if (
    url.protocol !== "https:" ||
    url.host !== "registry.npmjs.org" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new Error(`${file}: ${location} uses disallowed resolved URL: ${resolved}`);
  }
}

/**
 * @param {string} file
 * @param {string} location
 * @param {unknown} integrity
 */
function assertIntegrity(file, location, integrity) {
  if (typeof integrity !== "string" || integrity.trim() === "") {
    throw new Error(`${file}: ${location} must have a non-empty integrity string`);
  }
}

/**
 * @param {string} file
 * @param {string} location
 * @param {Record<string, unknown>} entry
 */
function checkResolvedEntry(file, location, entry) {
  if (Object.hasOwn(entry, "resolved")) {
    assertRegistryUrl(file, location, entry["resolved"]);
    assertIntegrity(file, location, entry["integrity"]);
  }
}

/**
 * @param {string} file
 * @param {string} prefix
 * @param {unknown} deps
 */
function checkDependencies(file, prefix, deps) {
  if (!isRecord(deps)) {
    return;
  }
  for (const [name, entry] of Object.entries(deps)) {
    if (!isRecord(entry)) {
      continue;
    }
    const location = `${prefix}.${name}`;
    checkResolvedEntry(file, location, entry);
    if (Object.hasOwn(entry, "dependencies")) {
      checkDependencies(file, `${location}.dependencies`, entry["dependencies"]);
    }
  }
}

/**
 * @param {string} file
 */
function checkLockfile(file) {
  const lock = readJson(file);
  if (!isRecord(lock)) {
    throw new Error(`${file}: lockfile root must be an object`);
  }
  const lockfileVersion = lock["lockfileVersion"];
  if (lockfileVersion !== 2 && lockfileVersion !== 3) {
    throw new Error(`${file}: unexpected lockfileVersion ${String(lockfileVersion)}`);
  }
  const packages = lock["packages"];
  if (!isRecord(packages)) {
    throw new Error(`${file}: missing packages map`);
  }
  for (const [pkgPath, entry] of Object.entries(packages)) {
    if (isRecord(entry)) {
      checkResolvedEntry(file, `packages[${JSON.stringify(pkgPath)}]`, entry);
    }
  }
  if (Object.hasOwn(lock, "dependencies")) {
    checkDependencies(file, "dependencies", lock["dependencies"]);
  }
}

for (const file of LOCKFILES) {
  checkLockfile(file);
}
