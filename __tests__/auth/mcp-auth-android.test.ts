import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { androidKeystoreStore } from "../../android-keystore.ts";

function tempHome() {
  const home = mkdtempSync(join(tmpdir(), "pi-mcp-android-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function keystoreFixture() {
  const home = tempHome();
  const keys = join(home, "keys");
  const records = join(home, ".fitch-mcp-adapter", "android");
  const bin = join(home, "bin");
  const cli = join(bin, "termux-keystore");
  mkdirSync(keys);
  mkdirSync(bin);
  const source = readFileSync(new URL("../fixtures/termux-keystore.cjs", import.meta.url), "utf8");
  writeFileSync(cli, `#!${process.execPath}\n${source}`, { mode: 0o700 });
  return {
    home,
    keys,
    records,
    cli,
    run: (phase: string) => {
      const worker = fileURLToPath(
        new URL("../fixtures/android-keystore-worker.ts", import.meta.url),
      );
      const result = spawnSync(process.execPath, [worker, phase], {
        cwd: home,
        env: {
          HOME: home,
          USERPROFILE: home,
          PREFIX: home,
          PATH: home,
          TMPDIR: home,
          PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
        },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
    },
  };
}

describe.skipIf(process.platform === "win32")("Android OAuth credential storage", () => {
  afterEach(() => vi.unstubAllEnvs());

  it(
    "persists private encrypted records across processes and logs out only the exact URL",
    { timeout: 15_000 },
    () => {
      const { run, keys, records } = keystoreFixture();
      run("seed");
      const files = readdirSync(records);
      expect(files).toHaveLength(1);
      const [file] = files;
      if (file === undefined) {
        throw new Error("No credential was persisted");
      }
      const path = join(records, file);
      expect(statSync(records).mode & 0o777).toBe(0o700);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readFileSync(path).includes("synthetic-token-")).toBe(false);
      expect(readdirSync(keys)).toHaveLength(1);

      run("read-and-logout");
      expect(existsSync(path)).toBe(false);
      expect(readdirSync(keys)).toHaveLength(1);
    },
  );

  it.each(["tampered", "lost-key"])(
    "reports unavailable credentials and recovers through OAuth logout: %s",
    { timeout: 15_000 },
    (phase) => {
      const { run, keys, records } = keystoreFixture();
      run(phase);
      expect(readdirSync(keys)).toHaveLength(1);
      expect(readdirSync(records)).toHaveLength(1);
    },
  );

  it("rejects a truncated signature without persisting a credential", () => {
    const { home, records, run } = keystoreFixture();
    writeFileSync(join(home, "bin", "short-signature"), "");
    run("short-signature");
    expect(existsSync(records) ? readdirSync(records) : []).toEqual([]);
  });

  it("can replace a record after its keystore alias is lost", async () => {
    const { home, keys, cli } = keystoreFixture();
    vi.stubEnv("HOME", home);
    const store = androidKeystoreStore("fitch-mcp-adapter.oauth", cli);
    await store.write("account", "original credential");
    const aliases = readdirSync(keys);
    expect(aliases).toHaveLength(1);
    for (const alias of aliases) {
      rmSync(join(keys, alias));
    }
    await store.write("account", "replacement credential");
    expect(await store.read("account")).toBe("replacement credential");
  });

  it.each(["missing", "unloadable", "working"])("diagnoses a %s native Android binding", (mode) => {
    const home = tempHome();
    const source = fileURLToPath(new URL("../..", import.meta.url));
    writeFileSync(join(home, "package.json"), '{"type":"module"}');
    mkdirSync(join(home, "roam"));
    for (const file of globSync(["*.ts", "roam/*.ts"], { cwd: source })) {
      cpSync(join(source, file), join(home, file));
    }

    const modules = join(home, "node_modules");
    cpSync(
      join(source, "node_modules", "@napi-rs", "keyring"),
      join(modules, "@napi-rs", "keyring"),
      {
        recursive: true,
      },
    );
    for (const dependency of ["smol-toml", "strip-json-comments", "zod"]) {
      symlinkSync(join(source, "node_modules", dependency), join(modules, dependency), "dir");
    }
    if (mode !== "missing") {
      const binding = join(modules, "@napi-rs", "keyring-android-arm64");
      mkdirSync(binding);
      writeFileSync(join(binding, "package.json"), '{"version":"2.1.0","main":"index.cjs"}');
      if (mode === "unloadable") {
        writeFileSync(
          join(binding, "index.cjs"),
          'throw new Error("synthetic binding cannot load");',
        );
      } else {
        copyFileSync(
          new URL("../fixtures/android-keyring-test-binding.cjs", import.meta.url),
          join(binding, "index.cjs"),
        );
      }
    }

    const probe = fileURLToPath(new URL("../fixtures/android-keyring-probe.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [probe, mode], {
      cwd: home,
      env: {
        HOME: home,
        PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
        PATH: dirname(process.execPath),
        TMPDIR: home,
      },
      encoding: "utf8",
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  });
});
