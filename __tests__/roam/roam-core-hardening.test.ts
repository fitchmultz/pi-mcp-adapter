import {
  createRoamCoreTempRoot,
  activeOwnership,
  delay,
  asHeldRef,
  asHoldingHere,
  asHoldingAgent,
  makeEndedRefState,
  makeManualWatchable,
  makeFakeExecutionEnv,
} from "./roam-core-harness.ts";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import {
  BACKGROUND_CONTEXT as context,
  constant,
  NO_KIND,
  type RefState,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { McpServerKind } from "@earendil-works/pi-roam/v1/mcp";
import { FileError } from "@earendil-works/pi-roam/v1/server";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import type { HeldThing, Holding } from "@earendil-works/pi-roam/v1/worker/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasAdapterSpecificServerConfig } from "../../durable.ts";
import { sanitizeRowContent } from "../../mcp-panel-text.ts";
import { Coexistence, followOwnership, type Ownership } from "../../roam/coexistence.ts";
import { nativeTimeoutProtocol } from "../../roam/native-config.ts";
import {
  stripTerminalEscapeSequences,
  TERMINAL_ESCAPE_SEQUENCE,
} from "../../roam/terminal-text.ts";
import { nativeLocationFiles } from "../../roam/worker.ts";

const tempRoot = await createRoamCoreTempRoot();

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("roam-core coexistence, file observation, and native input", () => {
  it("R08-01: orders #listed* vs #observed* by monotonic #fileVersion, prunes unlisted #observed*, and clears #observed* on setMachineId", () => {
    const coexistence = new Coexistence(hasAdapterSpecificServerConfig);
    coexistence.ownership = activeOwnership;
    coexistence.cwd = "/repo";
    coexistence.isLocalMachine = false;
    coexistence.setMachineId("machine-a");

    const entry = { url: "https://svc.example/mcp" };
    const machinePath = "/home/user/.config/pi/mcp.json";
    const projectPath = "/repo/.pi/mcp.json";

    // v1 listed -> yields both machine & project servers.
    coexistence.setNativeFiles([
      {
        source: "machine",
        machine: "machine-a",
        text: JSON.stringify({ mcpServers: { m: entry } }),
      },
      {
        source: "project",
        machine: "machine-a",
        folder: "/repo",
        text: JSON.stringify({ mcpServers: { p: entry } }),
      },
    ]);
    expect(coexistence.shouldManageServer("m", entry, machinePath, { m: entry })).toBe(false);
    expect(coexistence.shouldManageServer("p", entry, projectPath, { p: entry })).toBe(false);

    // v2 observed removes servers -> newer observed beats older listed!
    coexistence.observeMachineFile("machine-a", machinePath, JSON.stringify({ mcpServers: {} }));
    coexistence.observeMachineFile("machine-a", projectPath, JSON.stringify({ mcpServers: {} }));
    expect(coexistence.shouldManageServer("m", entry, machinePath, { m: entry })).toBe(true);
    expect(coexistence.shouldManageServer("p", entry, projectPath, { p: entry })).toBe(true);

    // v3 listed restores servers -> newer listed beats older observed!
    coexistence.setNativeFiles([
      {
        source: "machine",
        machine: "machine-a",
        text: JSON.stringify({ mcpServers: { m: entry } }),
      },
      {
        source: "project",
        machine: "machine-a",
        folder: "/repo",
        text: JSON.stringify({ mcpServers: { p: entry } }),
      },
    ]);
    expect(coexistence.shouldManageServer("m", entry, machinePath, { m: entry })).toBe(false);
    expect(coexistence.shouldManageServer("p", entry, projectPath, { p: entry })).toBe(false);

    // v4 observed caches servers, then setNativeFiles([]) removes keys from #listed* -> prunes #observed*!
    coexistence.observeMachineFile(
      "machine-a",
      machinePath,
      JSON.stringify({ mcpServers: { m: entry } }),
    );
    coexistence.observeMachineFile(
      "machine-a",
      projectPath,
      JSON.stringify({ mcpServers: { p: entry } }),
    );
    coexistence.setNativeFiles([]);
    expect(coexistence.shouldManageServer("m", entry, machinePath, { m: entry })).toBe(true);
    expect(coexistence.shouldManageServer("p", entry, projectPath, { p: entry })).toBe(true);

    // setMachineId clears #observed* even for keys never listed.
    coexistence.observeMachineFile(
      "machine-a",
      machinePath,
      JSON.stringify({ mcpServers: { m: entry } }),
    );
    expect(coexistence.shouldManageServer("m", entry, machinePath, { m: entry })).toBe(false);
    coexistence.setMachineId("machine-b");
    coexistence.setMachineId("machine-a");
    expect(coexistence.shouldManageServer("m", entry, machinePath, { m: entry })).toBe(true);
  });

  it("R08-02: localProjectFile treats non-ENOENT read errors as accepted: false", async () => {
    const projectDir = await mkdtemp(join(tempRoot, "r08-02-"));
    const unreadableProjectFile = join(projectDir, ".pi", "mcp.json");
    // Creating a directory at the mcp.json path causes readFileSync to throw EISDIR (non-ENOENT).
    await mkdir(unreadableProjectFile, { recursive: true });

    const coexistence = new Coexistence(hasAdapterSpecificServerConfig);
    coexistence.ownership = activeOwnership;
    coexistence.cwd = projectDir;
    coexistence.isLocalMachine = true;
    coexistence.setMachineId("local");

    const entry = { url: "https://proj.example/mcp" };
    coexistence.observeMachineFile(
      "local",
      "/home/user/.config/pi/mcp.json",
      JSON.stringify({ mcpServers: { svc: entry } }),
    );

    // Because localProjectFile returns accepted: false on EISDIR, project-sourced entry is retained (managed).
    expect(
      coexistence.shouldManageServer("svc", entry, unreadableProjectFile, { svc: entry }),
    ).toBe(true);
  });

  it("R08-03: followOwnership re-attaches transiently closed watchables on value change or live refresh without spinning or re-watching ended refs", async () => {
    const kinds = makeManualWatchable<Readonly<Record<string, unknown>>>({ "pi.mcp.server": {} });
    const held = makeManualWatchable<Holding | null | undefined>(undefined);
    const updates: Ownership[] = [];

    const stop = followOwnership(kinds.watchable, held.watchable, (value) => {
      updates.push(value);
    });
    try {
      await vi.waitFor(() => expect(kinds.watchCalls()).toBe(1));
      expect(updates.at(-1)?.active).toBe(true);

      // Transient close without value change: does NOT spin-loop.
      kinds.closeCurrent();
      await delay(25);
      expect(kinds.watchCalls()).toBe(1);

      // Live refresh from another watchable (held) re-attaches kinds!
      held.setValue(null, true);
      await vi.waitFor(() => expect(kinds.watchCalls()).toBe(2));

      // Now kinds changes are observed again!
      kinds.setValue({}, true);
      await vi.waitFor(() => expect(updates.at(-1)?.active).toBe(false));

      // Transient close WITH value change re-attaches immediately.
      const before = kinds.watchCalls();
      kinds.setValue({ "pi.mcp.server": {} }, false);
      kinds.closeCurrent();
      await vi.waitFor(() => expect(kinds.watchCalls()).toBeGreaterThan(before));
      expect(updates.at(-1)?.active).toBe(true);

      // Permanently-ended ref state is NOT re-watched even on live refreshes.
      const endedRefState = makeManualWatchable<RefState>(makeEndedRefState());
      const livePairState = makeManualWatchable<RefState>({ kind: "live" });
      const endedThing: HeldThing = {
        thing: ids.thing("ended-srv", McpServerKind),
        workspace: ids.workspace("ws"),
        depth: 0,
        kind: McpServerKind.name,
        implements: NO_KIND,
        ref: asHeldRef({
          state: endedRefState.watchable,
          granted: new Set(["use"]),
        }),
        granted: new Set(["use"]),
      };
      const holding: Holding = {
        here: asHoldingHere({ state: livePairState.watchable }),
        agent: asHoldingAgent({ state: livePairState.watchable }),
        things: new Map([[McpServerKind.name, [endedThing]]]),
      };
      held.setValue(holding, true);
      await delay(25);
      expect(endedRefState.watchCalls()).toBe(0);
    } finally {
      stop();
    }
  });

  it("R08-04: readNativeText distinguishes not_found from I/O errors with unreadable: true and keeps one machine entry per location", async () => {
    const device = ids.thing("dev", Machine);
    const missingEnv = makeFakeExecutionEnv("env-missing", "/work/a");
    const unreadableEnv = makeFakeExecutionEnv("env-io", "/work/b", {
      readTextFile: async () => ({
        ok: false as const,
        error: new FileError("permission_denied", "EACCES"),
      }),
    });

    const open = {
      locations: constant({
        [ids.conversation("c1")]: { machine: device, folder: ids.folder("/work/a") },
        [ids.conversation("c2")]: { machine: device, folder: ids.folder("/work/b") },
        [ids.conversation("c3")]: { machine: device, folder: ids.folder("/work/c") },
      }),
      env: async ({ folder }: Location) => (folder === "/work/a" ? missingEnv : unreadableEnv),
    };

    const files = await nativeLocationFiles(open, activeOwnership, context);
    // One machine entry per location (3 locations -> 3 machine entries: 1 missingEnv, 2 unreadableEnv).
    const machineFiles = files.filter((file) => file.source === "machine");
    expect(machineFiles).toHaveLength(3);
    expect(machineFiles[0]).toEqual({ source: "machine", machine: "env-missing", text: undefined });
    expect(machineFiles[1]).toEqual({
      source: "machine",
      machine: "env-io",
      text: undefined,
      unreadable: true,
    });
    expect(machineFiles[2]).toEqual({
      source: "machine",
      machine: "env-io",
      text: undefined,
      unreadable: true,
    });

    // Unreadable files produce accepted: false in Coexistence so servers are retained instead of dropped.
    const coexistence = new Coexistence(hasAdapterSpecificServerConfig);
    coexistence.ownership = activeOwnership;
    coexistence.setMachineId("env-io");
    coexistence.cwd = "/work/b";
    coexistence.setNativeFiles(files);
    const entry = { url: "https://svc.example/mcp" };
    expect(
      coexistence.shouldManageServer("svc", entry, "/home/remote/.config/pi/mcp.json", {
        svc: entry,
      }),
    ).toBe(true);
    expect(
      coexistence.shouldManageServer("svc", entry, "/work/b/.pi/mcp.json", { svc: entry }),
    ).toBe(true);
  });

  it("R08-19: nativeTimeoutProtocol clamps rounded timeout ms to [1, 2_147_483_647]", () => {
    expect(nativeTimeoutProtocol({ timeout: 0.0001 })).toEqual({ requestTimeoutMs: 1 });
    expect(nativeTimeoutProtocol({ timeout: 9_999_999 })).toEqual({
      requestTimeoutMs: 2_147_483_647,
    });
    expect(nativeTimeoutProtocol({ timeout: 2.5 })).toEqual({ requestTimeoutMs: 2500 });
    expect(nativeTimeoutProtocol({ timeout: 0 })).toEqual({});
    expect(nativeTimeoutProtocol({ timeout: -5 })).toEqual({});
    expect(nativeTimeoutProtocol({ timeout: Number.NaN })).toEqual({});
    expect(nativeTimeoutProtocol({ timeout: Number.POSITIVE_INFINITY })).toEqual({});
  });

  it("R08-20: single-pass terminal escape scanner handles 7-bit/8-bit C1 sequences, preserves text after C1 ST, ignores inner OSC inside DCS/APC/SOS/PM, and stays compatible with mcp-panel-text", () => {
    // Inner \x1b] inside open DCS/APC/SOS/PM with both BEL and \x1b\\ must not split the outer string.
    expect(stripTerminalEscapeSequences("\x1bPfoo\x1b]0;inner\x07still-dcs\x1b\\keep")).toBe(
      "keep",
    );
    expect(stripTerminalEscapeSequences("\x1bPfoo\x1b]0;inner\x1b\\keep")).toBe("keep");
    expect(stripTerminalEscapeSequences("\x1b_foo\x1b]0;inner\x1b\\keep")).toBe("keep");
    expect(stripTerminalEscapeSequences("\x1b^foo\x1b]0;inner\x07still-pm\x1b\\keep")).toBe("keep");
    expect(stripTerminalEscapeSequences("\x1bXfoo\x1b]0;inner\x07still-sos\x1b\\keep")).toBe(
      "keep",
    );

    // 7-bit and 8-bit C1 sequences terminated by \x9c preserve trailing text.
    expect(stripTerminalEscapeSequences("\x1b]0;title\x9cafter-osc")).toBe("after-osc");
    expect(stripTerminalEscapeSequences("\x1b_apc\x9cafter-apc")).toBe("after-apc");
    expect(stripTerminalEscapeSequences("\x1bPdcs\x9cafter-dcs")).toBe("after-dcs");
    expect(stripTerminalEscapeSequences("\x1b^pm\x9cafter-pm")).toBe("after-pm");
    expect(stripTerminalEscapeSequences("\x1bXsos\x9cafter-sos")).toBe("after-sos");
    expect(stripTerminalEscapeSequences("\x9d0;title\x9cafter-c1-osc")).toBe("after-c1-osc");
    expect(stripTerminalEscapeSequences("\x9fapc\x9cafter-c1-apc")).toBe("after-c1-apc");
    expect(stripTerminalEscapeSequences("\x9fapc\x07after-c1-apc-bel")).toBe("after-c1-apc-bel");
    expect(stripTerminalEscapeSequences("\x90dcs\x9cafter-c1-dcs")).toBe("after-c1-dcs");
    expect(stripTerminalEscapeSequences("\x98sos\x9cafter-c1-sos")).toBe("after-c1-sos");
    expect(stripTerminalEscapeSequences("\x9epm\x9cafter-c1-pm")).toBe("after-c1-pm");
    expect(stripTerminalEscapeSequences("\x9b31;1mred\x9b0m")).toBe("red");
    expect(stripTerminalEscapeSequences("\x1b[32mgreen\x1b[0m\x1bMnext")).toBe("greennext");

    // Unterminated string sequences strip through EOF.
    expect(stripTerminalEscapeSequences("ok\x1bPunderway")).toBe("ok");
    expect(stripTerminalEscapeSequences("ok\x90underway")).toBe("ok");

    // Compatibility with mcp-panel-text.ts:158 (TERMINAL_ESCAPE_SEQUENCE anchored at ^ + sanitizeRowContent).
    expect("\x1b[2Jrest".match(TERMINAL_ESCAPE_SEQUENCE)?.[0]).toBe("\x1b[2J");
    expect("\x9b2Jrest".match(TERMINAL_ESCAPE_SEQUENCE)?.[0]).toBe("\x9b2J");
    expect(sanitizeRowContent("\x1b[32mok\x1b[0m\x1bPdrop\x9c visible")).toBe(
      "\x1b[32mok\x1b[0m visible",
    );
  });
});
