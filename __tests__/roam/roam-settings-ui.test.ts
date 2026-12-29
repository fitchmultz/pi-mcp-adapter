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
  ErrorLine,
  InputRow,
  PickRow,
  RowHeading,
  RowList,
  RowNote,
  useHeld,
  ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { McpAdapterSettingsKind, SETTINGS_UI_READ } from "../../roam/settings-contract.ts";
import { McpAdapterSettings } from "../../roam/settings-ui.tsx";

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
    const configureMock = vi.fn<() => Promise<{ readonly revision: number }>>(
      () => dropdownSave.promise,
    );
    const errors: unknown[] = [];
    const host = createHost({
      address: Server(),
      principal: { kind: "server" },
      onError: (error) => errors.push(error),
    });

    let pushServerState: ((idleTimeout: number | null, revision: number) => void) | undefined;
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
          const revision = object.writable<number>(1);
          pushServerState = (nextIdle, nextRev) => {
            idleTimeout.set(nextIdle);
            revision.set(nextRev);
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
            requestTimeoutMs: () => constant(null),
            servers: () => constant({}),
            secretsRevision: () => constant(""),
            revision: () => object.derive([revision], ([value]) => value),
            configure: () => configureMock(),
            upsertServer: async () => null,
            removeServer: async () => null,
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

      // Revert back to "10" while the dropdown save is STILL in flight:
      // because limitsPending is false, returning to "10" clears both dirty UI and the dirty sequence marker.
      await act(async () => {
        typeIntoInput(idleInput, "10");
      });
      expect(idleInput.value).toBe("10");
      expect(container.querySelector("[data-mcp-save-limits]")).toBeNull();

      // Resolve the dropdown save AND push an external remote update idleTimeout: 25 (revision: 2).
      await act(async () => {
        dropdownSave.resolve({ revision: 2 });
        await Promise.resolve();
      });
      await act(async () => {
        pushServerState?.(25, 2);
      });

      // Incoming remote update "25" applies cleanly (NOT masked by a stale dirty marker!).
      await vi.waitFor(() => {
        expect(idleInput.value).toBe("25");
      });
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
