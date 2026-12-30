import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import {
  createHost,
  defineFacet as chordFacet,
  keyedEntries,
  translationsFacet,
} from "@earendil-works/chord";
import { HostProvider } from "@earendil-works/chord/react";
import { allow, BACKGROUND_CONTEXT as context, constant, Server } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
  ActionRow,
  componentOf,
  Components,
  ConfirmSheet,
  ErrorLine,
  InputRow,
  PickRow,
  RowHeading,
  RowList,
  RowNote,
  RowSheet,
  SwitchRow,
  useHeld,
  ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { JSDOM } from "jsdom";
import { act, createElement, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  McpAdapterSettingsKind,
  type PublicMcpServer,
  type RemoveServerInput,
  SETTINGS_UI_READ,
  type UpsertServerInput,
} from "../../roam/settings-contract.ts";
import { McpAdapterSettings, McpAdapterSettingsMake } from "../../roam/settings-ui.tsx";

describe("Roam native MCP adapter settings UI", () => {
  it("clears limits dirty state when editing a timeout during an in-flight dropdown save", async () => {
    const dom = new JSDOM("<main></main>", { pretendToBeVisual: true });
    for (const key of [
      "window",
      "document",
      "HTMLElement",
      "HTMLInputElement",
      "HTMLSelectElement",
      "Element",
      "Node",
      "Event",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ] as const) {
      vi.stubGlobal(key, dom.window[key]);
    }
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    // Import react-dom/client AFTER installing DOM globals so React initializes its DOM event pipeline cleanly.
    const { createRoot } = await import("react-dom/client");

    const workspace = ids.workspace("ws-settings-ui");
    const thing = ids.thing("thing-settings-ui", McpAdapterSettingsKind);
    const person = ids.person("person-settings-ui");
    const dropdownSave = Promise.withResolvers<{ readonly revision: number }>();
    const idleOnlySave = Promise.withResolvers<{ readonly revision: number }>();
    const configureMock = vi.fn<() => Promise<{ readonly revision: number }>>(
      () => dropdownSave.promise,
    );
    const upsertMock = vi.fn<(input: UpsertServerInput) => Promise<null>>(async () => null);
    const removeMock = vi.fn<(input: RemoveServerInput) => Promise<null>>(async () => null);
    const legacy: PublicMcpServer = {
      kind: "http",
      url: "https://legacy.test/mcp",
      hasBearerToken: false,
      secretHeaderNames: [],
    };
    const errors: unknown[] = [];
    const host = createHost({
      address: Server(),
      principal: { kind: "server" },
      onError: (error) => errors.push(error),
    });

    let pushServerState:
      | ((next: {
          readonly idleTimeout: number | null;
          readonly requestTimeoutMs: number | null;
          readonly revision: number;
        }) => void)
      | undefined;
    let updateServer: ((next: PublicMcpServer) => void) | undefined;
    const page = chordFacet((app, self) => {
      app.serve(Components, {
        compose: (table, ctx) =>
          keyedEntries(
            table,
            (entries) => Object.fromEntries(entries.map((entry) => [entry.token.name, entry])),
            (issue) => ctx.report(issue),
          ),
      });
      self.contribute(Components, [
        componentOf(RowHeading, ({ children }) => createElement("h3", null, children)),
        componentOf(RowNote, ({ children, data }) => createElement("p", data, children)),
        componentOf(RowList, ({ children, data }) => createElement("ul", data, children)),
        componentOf(ErrorLine, ({ text }) => createElement("div", { role: "alert" }, text)),
        componentOf(ValueRow, ({ label, data, onChoose }) =>
          createElement("button", { ...data, onClick: onChoose, type: "button" }, label),
        ),
        componentOf(RowSheet, ({ children, onClose }) =>
          createElement("div", null, children({ close: onClose, rename: () => undefined })),
        ),
        componentOf(ConfirmSheet, ({ act: label, onConfirm }) =>
          createElement(
            "button",
            {
              "data-confirm-remove": "",
              onClick: () => onConfirm(context),
              type: "button",
            },
            label,
          ),
        ),
        componentOf(SwitchRow, ({ label }) => createElement("div", null, label)),
        componentOf(ActionRow, ({ label, data, onChoose, disabled }) =>
          createElement("button", { ...data, disabled, onClick: onChoose, type: "button" }, label),
        ),
        componentOf(PickRow, ({ data, value, options, onPick, pending }) =>
          createElement(
            "select",
            {
              ...data,
              disabled: pending,
              value,
              onChange: (event: { readonly currentTarget: { readonly value: string } }) =>
                onPick?.(event.currentTarget.value),
            },
            options.map((opt) =>
              createElement("option", { key: opt.value, value: opt.value }, opt.label),
            ),
          ),
        ),
        componentOf(InputRow, ({ data, value, onChange }) =>
          createElement("input", {
            ...data,
            type: "text",
            value,
            onChange: (event: { readonly currentTarget: { readonly value: string } }) =>
              onChange(event.currentTarget.value),
          }),
        ),
      ]);
      app.serve(
        McpAdapterSettingsKind.contract,
        (_params, _principal, _admission, object) => {
          const idleTimeout = object.writable<number | null>(10);
          const requestTimeoutMs = object.writable<number | null>(30000);
          const revision = object.writable<number>(1);
          const servers = object.writable<Record<string, PublicMcpServer>>({ legacy });
          updateServer = (next) => servers.set({ legacy: next });
          pushServerState = (next) => {
            idleTimeout.set(next.idleTimeout);
            requestTimeoutMs.set(next.requestTimeoutMs);
            revision.set(next.revision);
          };
          return {
            name: constant("Fitch MCP Adapter"),
            includeNativePi: () => constant(null),
            hostConfigDiscovery: () => constant(null),
            toolPrefix: () => constant(null),
            disableProxyTool: () => constant(null),
            directTools: () => constant(null),
            freezeDirectTools: () => constant(null),
            exposeResources: () => constant(null),
            exposeSkills: () => constant(null),
            autoAuth: () => constant(null),
            traceEnabled: () => constant(null),
            idleTimeout: () => object.derive([idleTimeout], ([value]) => value),
            requestTimeoutMs: () => object.derive([requestTimeoutMs], ([value]) => value),
            servers: () => object.derive([servers], ([value]) => value),
            secretsRevision: () => constant(""),
            revision: () => object.derive([revision], ([value]) => value),
            configure: () => configureMock(),
            upsertServer: upsertMock,
            removeServer: removeMock,
          };
        },
        {
          admit: () =>
            constant(
              allow({
                caller: { kind: "person" as const, person },
                granted: ["read", "edit"],
              }),
            ),
        },
      );
    });

    const loaded = await host.load(
      [
        { name: "translations", facet: translationsFacet() },
        { name: "settings-ui", facet: page },
      ],
      context,
    );
    expect(loaded.failed).toEqual([]);

    const route = {
      value: undefined,
      inner: [],
      go: () => undefined,
      replace: () => undefined,
    };

    function Harness() {
      const held = useHeld(McpAdapterSettingsKind.contract, { workspace, thing }, SETTINGS_UI_READ);
      if (held.kind !== "ready") {
        return null;
      }
      return createElement(McpAdapterSettings, {
        workspace,
        thing,
        route,
        readOnly: false,
        kept: null,
        held: held.held,
      });
    }

    const container = document.querySelector("main");
    assert(container !== null);
    const root = createRoot(container);

    const typeIntoInput = (input: HTMLInputElement, next: string): void => {
      input.focus();
      const descriptor = Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      );
      descriptor?.set?.call(input, next);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    };

    try {
      await act(async () => {
        root.render(createElement(HostProvider, { host }, createElement(Harness)));
      });

      const traceSelect = await vi.waitFor(() => {
        const el = container.querySelector<HTMLSelectElement>(
          'select[data-mcp-setting="traceEnabled"]',
        );
        assert(el !== null);
        return el;
      });
      const idleInput = container.querySelector<HTMLInputElement>(
        'input[data-mcp-setting="idleTimeout"]',
      );
      assert(idleInput !== null);
      expect(idleInput.value).toBe("10");
      expect(container.querySelector("[data-mcp-save-limits]")).toBeNull();

      // Trigger dropdown save (`traceEnabled: true`) -> action.pending becomes true while limitsPending stays false.
      await act(async () => {
        const descriptor = Object.getOwnPropertyDescriptor(
          dom.window.HTMLSelectElement.prototype,
          "value",
        );
        descriptor?.set?.call(traceSelect, "on");
        traceSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      });
      expect(configureMock).toHaveBeenCalledTimes(1);
      expect(
        container.querySelector("[data-mcp-adapter-settings]")?.getAttribute("aria-busy"),
      ).toBe("true");

      // While the dropdown save is in flight, type "15" -> React state becomes dirty and renders Save limits.
      await act(async () => {
        typeIntoInput(idleInput, "15");
      });
      expect(idleInput.value).toBe("15");
      expect(container.querySelector("[data-mcp-save-limits]")).not.toBeNull();

      // R09-10: Revert to the same numeric value with leading zeros while the dropdown save is in flight.
      // because limitsPending is false, returning to "10" clears both dirty UI and the dirty sequence marker.
      await act(async () => {
        typeIntoInput(idleInput, "010");
      });
      expect(idleInput.value).toBe("010");
      expect(container.querySelector("[data-mcp-save-limits]")).toBeNull();

      // Resolve the dropdown save AND push an external remote update idleTimeout: 25 (revision: 2).
      await act(async () => {
        dropdownSave.resolve({ revision: 2 });
        await Promise.resolve();
      });
      await act(async () => {
        pushServerState?.({ idleTimeout: 25, requestTimeoutMs: 30000, revision: 2 });
      });

      // Incoming remote update "25" applies cleanly (NOT masked by a stale dirty marker!).
      await vi.waitFor(() => {
        expect(idleInput.value).toBe("25");
      });

      // Second scenario: save ONLY idleTimeout (`25 -> 15`) while editing the OTHER limit (`requestTimeoutMs: 30000 -> 45000 -> 30000`).
      // Because pending state is tracked per submitted field, reverting requestTimeoutMs clears its dirty marker cleanly!
      configureMock.mockImplementationOnce(() => idleOnlySave.promise);

      const requestInput = container.querySelector<HTMLInputElement>(
        'input[data-mcp-setting="requestTimeoutMs"]',
      );
      assert(requestInput !== null);
      expect(requestInput.value).toBe("30000");

      await act(async () => {
        typeIntoInput(idleInput, "15");
      });
      const saveLimitsButton = container.querySelector<HTMLButtonElement>("[data-mcp-save-limits]");
      assert(saveLimitsButton !== null);
      await act(async () => {
        saveLimitsButton.click();
      });
      expect(configureMock).toHaveBeenCalledTimes(2);

      // While idleTimeout save is in flight, edit requestTimeoutMs to "45000" and revert back to "30000".
      await act(async () => {
        typeIntoInput(requestInput, "45000");
      });
      expect(requestInput.value).toBe("45000");
      await act(async () => {
        typeIntoInput(requestInput, "30000");
      });
      expect(requestInput.value).toBe("30000");

      // Deliver remote update changing requestTimeoutMs to 60000 WHILE idleOnlySave is STILL in flight!
      await act(async () => {
        pushServerState?.({ idleTimeout: 25, requestTimeoutMs: 60000, revision: 3 });
      });

      // Unsubmitted requestTimeoutMs updates immediately during the in-flight window (NOT frozen by idleTimeout's save!),
      // while submitted idleTimeout keeps its in-flight value "15".
      await vi.waitFor(() => {
        expect(requestInput.value).toBe("60000");
      });
      expect(idleInput.value).toBe("15");

      // Now resolve idleTimeout save and push its committed state.
      await act(async () => {
        idleOnlySave.resolve({ revision: 4 });
        await Promise.resolve();
      });
      await act(async () => {
        pushServerState?.({ idleTimeout: 15, requestTimeoutMs: 60000, revision: 4 });
      });
      await vi.waitFor(() => {
        expect(idleInput.value).toBe("15");
      });
      expect(requestInput.value).toBe("60000");

      // R09-16: A legacy server has no revision, but a sheet opened against it must
      // send its original revision for both edits and removal after a replacement appears.
      const click = async (selector: string): Promise<void> => {
        const target = container.querySelector<HTMLButtonElement>(selector);
        assert(target !== null);
        await act(async () => target.click());
      };
      const row = '[data-mcp-configured-server="legacy"]';
      await click(row);
      await click("[data-mcp-save-server]");
      expect(upsertMock).toHaveBeenCalledWith(
        expect.objectContaining({
          previousName: "legacy",
          expectedServerRevision: 0,
        }),
        expect.anything(),
      );
      await click(row);
      await act(async () =>
        updateServer?.({ ...legacy, url: "https://replacement.test/mcp", revision: 9 }),
      );
      await click('[data-mcp-remove-server="legacy"]');
      await click("[data-confirm-remove]");
      expect(removeMock).toHaveBeenCalledWith(
        { name: "legacy", expectedServerRevision: 0 },
        expect.anything(),
      );

      // Non-consumed Roam toggles must NOT be exposed in the Roam Global Settings UI.
      expect(container.querySelector('[data-mcp-setting="freezeDirectTools"]')).toBeNull();
      expect(container.querySelector('[data-mcp-setting="autoAuth"]')).toBeNull();
      expect(container.querySelector('[data-mcp-setting="exposeSkills"]')).toBeNull();
      expect(errors).toEqual([]);
    } finally {
      await act(async () => {
        root.unmount();
        dropdownSave.resolve({ revision: 2 });
        idleOnlySave.resolve({ revision: 4 });
      });
      await host.close(context);
      await setImmediate();
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });

  it("mounts McpAdapterSettingsMake without infinite re-renders and validates timeouts cleanly", async () => {
    const dom = new JSDOM("<main></main>", { pretendToBeVisual: true });
    for (const key of [
      "window",
      "document",
      "HTMLElement",
      "HTMLInputElement",
      "HTMLSelectElement",
      "Element",
      "Node",
      "Event",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ] as const) {
      vi.stubGlobal(key, dom.window[key]);
    }
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const { createRoot } = await import("react-dom/client");
    const workspace = ids.workspace("ws-settings-make");
    const errors: unknown[] = [];
    const host = createHost({
      address: Server(),
      principal: { kind: "server" },
      onError: (error) => errors.push(error),
    });
    const page = chordFacet((app, self) => {
      app.serve(Components, {
        compose: (table, ctx) =>
          keyedEntries(
            table,
            (entries) => Object.fromEntries(entries.map((entry) => [entry.token.name, entry])),
            (issue) => ctx.report(issue),
          ),
      });
      self.contribute(Components, [
        componentOf(RowHeading, ({ children }) => createElement("h3", null, children)),
        componentOf(RowNote, ({ children, data }) => createElement("p", data, children)),
        componentOf(RowList, ({ children, data }) => createElement("ul", data, children)),
        componentOf(ErrorLine, ({ text }) => createElement("div", { role: "alert" }, text)),
        componentOf(ValueRow, ({ label, data }) => createElement("li", data, label)),
        componentOf(PickRow, ({ data, value, options, onPick, pending }) =>
          createElement(
            "select",
            {
              ...data,
              disabled: pending,
              value,
              onChange: (event: { readonly currentTarget: { readonly value: string } }) =>
                onPick?.(event.currentTarget.value),
            },
            options.map((opt) =>
              createElement("option", { key: opt.value, value: opt.value }, opt.label),
            ),
          ),
        ),
        componentOf(InputRow, ({ data, value, onChange }) =>
          createElement("input", {
            ...data,
            type: "text",
            value,
            onChange: (event: { readonly currentTarget: { readonly value: string } }) =>
              onChange(event.currentTarget.value),
          }),
        ),
      ]);
    });
    const loaded = await host.load(
      [
        { name: "translations", facet: translationsFacet() },
        { name: "settings-make-ui", facet: page },
      ],
      context,
    );
    expect(loaded.failed).toEqual([]);

    let renderCount = 0;
    const states: Array<{ readonly kind: string }> = [];

    function MakeHarness() {
      renderCount += 1;
      const [, setMakeState] = useState<unknown>(undefined);
      return createElement(McpAdapterSettingsMake, {
        workspace,
        blocked: false,
        onState: (next) => {
          states.push(next);
          setMakeState(next);
        },
      });
    }

    const container = document.querySelector("main");
    assert(container !== null);
    const root = createRoot(container);

    const typeIntoInput = (input: HTMLInputElement, next: string): void => {
      input.focus();
      const descriptor = Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      );
      descriptor?.set?.call(input, next);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    };

    try {
      await act(async () => {
        root.render(createElement(HostProvider, { host }, createElement(MakeHarness)));
      });

      // Bounded render count proves MakeForm does NOT trigger an infinite render loop via useMakeState!
      expect(renderCount).toBeLessThan(10);
      expect(states.at(-1)?.kind).toBe("ready");
      expect(container.querySelector('[data-mcp-setting="freezeDirectTools"]')).toBeNull();
      expect(container.querySelector('[data-mcp-setting="autoAuth"]')).toBeNull();
      expect(container.querySelector('[data-mcp-setting="exposeSkills"]')).toBeNull();

      const idleInput = container.querySelector<HTMLInputElement>(
        'input[data-mcp-setting="idleTimeout"]',
      );
      assert(idleInput !== null);

      await act(async () => {
        typeIntoInput(idleInput, "-5");
      });
      expect(states.at(-1)?.kind).toBe("missing");

      await act(async () => {
        typeIntoInput(idleInput, "15");
      });
      expect(states.at(-1)?.kind).toBe("ready");
      const requestInput = container.querySelector<HTMLInputElement>(
        'input[data-mcp-setting="requestTimeoutMs"]',
      );
      assert(requestInput !== null);
      await act(async () => typeIntoInput(requestInput, "2147483648"));
      expect(states.at(-1)?.kind).toBe("missing");
      await act(async () => typeIntoInput(requestInput, "2147483647"));
      expect(states.at(-1)?.kind).toBe("ready");
      expect(renderCount).toBeLessThan(20);
      expect(errors).toEqual([]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      await host.close(context);
      await setImmediate();
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });
});
