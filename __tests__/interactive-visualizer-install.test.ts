import { expect, it } from "vitest";
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { withStorageLock } from "../storage-lock.ts";
import {
  fixture,
  initial,
  installedEntry,
  readConfig,
  serverName,
  writeConfig,
} from "./interactive-visualizer-install-fixture.ts";

it("shares the adapter's config lock before reading or writing an install", () => {
  const f = fixture();
  const { path } = f;
  writeConfig(path, initial);
  const original = readFileSync(path);
  withStorageLock(`${path}.lock.sqlite`, () => {
    const install = f.run("install");
    expect(install.status).not.toBe(0);
    expect(install.stderr).toContain("database is locked");
    const uninstall = f.run("uninstall");
    expect(uninstall.status).not.toBe(0);
    expect(uninstall.stderr).toContain("database is locked");
    expect(readFileSync(path)).toEqual(original);
  });
  expect(f.run("install")).toMatchObject({ status: 0, stderr: "" });
  expect(readConfig(path)).toEqual({
    ...initial,
    mcpServers: { ...initial.mcpServers, [serverName]: installedEntry },
  });
});

it.each([
  { mode: "default", configured: undefined, agent: "home/.pi/agent" },
  { mode: "absolute", configured: "  $ROOT/custom-agent  ", agent: "custom-agent" },
  { mode: "relative", configured: "custom-agent", agent: "project/custom-agent" },
  { mode: "tilde", configured: "~", agent: "home" },
  { mode: "tilde child", configured: "~/custom-agent", agent: "home/custom-agent" },
  { mode: "tilde backslash child", configured: "~\\custom-agent", agent: "home/custom-agent" },
])("installs and removes the example with $mode paths", ({ configured, agent }) => {
  const f = fixture(configured ?? null);
  const path = resolve(f.root, agent, "fitch-mcp-adapter", "mcp.json");
  expect(f.run("uninstall")).toMatchObject({
    status: 0,
    stderr: "",
    stdout: `No MCP config found at ${path}\n`,
  });
  expect(existsSync(dirname(path))).toBe(false);
  expect(f.run("install")).toMatchObject({ status: 0, stderr: "" });
  expect(readConfig(path)).toEqual({ mcpServers: { [serverName]: installedEntry } });
  expect(f.run("uninstall")).toMatchObject({ status: 0, stderr: "" });
  expect(readConfig(path)).toEqual({ mcpServers: {} });
});

it.skipIf(process.platform === "win32")("creates private config directories and files", () => {
  const f = fixture();
  const { path } = f;
  expect(f.run("install")).toMatchObject({ status: 0, stderr: "" });
  expect(readConfig(path)).toEqual({ mcpServers: { [serverName]: installedEntry } });
  expect(statSync(dirname(dirname(path))).mode & 0o777).toBe(0o700);
  expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(`${path}.lock.sqlite`).mode & 0o777).toBe(0o600);
});

it("resolves a symlinked config target before locking and replacing", () => {
  const f = fixture();
  const linkPath = join(f.cwd, "agent", "fitch-mcp-adapter", "mcp.json");
  const targetDir = join(f.root, "target-config");
  const targetPath = join(targetDir, "mcp.json");
  mkdirSync(targetDir, { recursive: true });
  writeConfig(targetPath, initial);
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(targetPath, linkPath);

  withStorageLock(`${targetPath}.lock.sqlite`, () => {
    const locked = f.run("install");
    expect(locked.status).not.toBe(0);
    expect(locked.stderr).toContain("database is locked");
  });
  expect(existsSync(`${linkPath}.lock.sqlite`)).toBe(false);

  expect(f.run("install")).toMatchObject({ status: 0, stderr: "" });
  expect(readConfig(targetPath)).toEqual({
    ...initial,
    mcpServers: { ...initial.mcpServers, [serverName]: installedEntry },
  });
  expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
  expect(f.run("uninstall")).toMatchObject({ status: 0, stderr: "" });
  expect(readConfig(targetPath)).toEqual(initial);
});

it("resolves a dangling relative config symlink against its physical parent", () => {
  const f = fixture("$ROOT/agent");
  const physicalAgent = join(f.root, "physical", "deep", "agent");
  mkdirSync(physicalAgent, { recursive: true });
  symlinkSync(physicalAgent, join(f.root, "agent"), "dir");
  const linkPath = join(f.root, "agent", "fitch-mcp-adapter", "mcp.json");
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync("../../shared/mcp.json", linkPath);
  const targetPath = join(f.root, "physical", "deep", "shared", "mcp.json");

  expect(f.run("install")).toMatchObject({ status: 0, stderr: "" });
  expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
  expect(readConfig(targetPath)).toEqual({ mcpServers: { [serverName]: installedEntry } });
  expect(existsSync(join(f.root, "shared", "mcp.json"))).toBe(false);

  expect(f.run("uninstall")).toMatchObject({ status: 0, stderr: "" });
  expect(readConfig(targetPath)).toEqual({ mcpServers: {} });
});

it("handles a write-time ENOENT only at the original uninstall boundary", () => {
  const f = fixture();
  const { path } = f;
  const config = { mcpServers: { [serverName]: installedEntry } };
  writeConfig(path, config);
  expect(f.run("uninstall", { disappearAt: path })).toMatchObject({
    status: 0,
    stderr: "",
    stdout: `No MCP config found at ${path}\n`,
  });
  expect(existsSync(dirname(path))).toBe(false);

  writeConfig(path, initial);
  const install = f.run("install", { disappearAt: path });
  expect(install.status).toBe(1);
  expect(install.stderr).toContain("ENOENT");
  expect(existsSync(dirname(path))).toBe(false);
});
