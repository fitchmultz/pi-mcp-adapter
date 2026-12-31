import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import {
  createHost,
  defineFacet as chordFacet,
  keyedEntries,
  translationsFacet,
} from "@earendil-works/chord";
import { HostProvider } from "@earendil-works/chord/react";
import {
  allow,
  BACKGROUND_CONTEXT as context,
  constant,
  deny,
  Server,
} from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
  ActionRow,
  componentOf,
  Components,
  ErrorLine,
  NotAvailable,
  RowHeading,
  RowList,
  RowNote,
  ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { createElement } from "react";
import { expect, vi } from "vitest";
import {
  type AdapterStatus,
  McpAdapterStatus,
  type ServerSnapshot,
  type StatusSnapshot,
} from "../../roam/status-contract.ts";
import { McpServersPane } from "../../roam/status-pane.tsx";
import { createRoamDom } from "./roam-web-dom.ts";

interface PaneOptions {
  readonly denial?: string;
  readonly refresh?: () => Promise<null>;
  readonly reconnect?: () => Promise<null>;
  readonly startSignIn?: (name: string) => Promise<{ authorizationUrl: string }>;
  readonly cancelSignIn?: (name: string) => Promise<null>;
}

export function readyPane(...servers: ServerSnapshot[]): StatusSnapshot {
  return {
    kind: "ready",
    servers,
    connectedCount: servers.filter(({ status }) => status === "connected").length,
    totalTools: servers.reduce((total, server) => total + server.toolCount, 0),
    updatedAt: 1,
  };
}

export async function paneButton(label: string): Promise<HTMLButtonElement> {
  return vi.waitFor(() => {
    const button = [...document.querySelectorAll("button")].find(
      (candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === label,
    );
    assert(button, `Expected button: ${label}`);
    assert(!button.disabled, `Expected enabled button: ${label}`);
    return button;
  });
}

export async function withPane(
  status: AdapterStatus | null,
  exercise: (pane: {
    readonly window: ReturnType<typeof createRoamDom>["window"];
    readonly setStatus: (next: AdapterStatus | null, links?: Record<string, string>) => void;
    readonly render: (key?: string) => void;
    readonly unmount: () => void;
  }) => Promise<void>,
  options?: PaneOptions,
): Promise<void> {
  const dom = createRoamDom();
  const session = ids.session("session");
  const errors: unknown[] = [];
  let updateStatus:
    | ((next: AdapterStatus | null, links: Record<string, string>) => void)
    | undefined;
  const host = createHost({
    address: Server(),
    principal: { kind: "server" },
    onError: (error) => errors.push(error),
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.body);
  let mounted = true;
  const unmount = () => {
    if (mounted) {
      mounted = false;
      root.unmount();
    }
  };
  try {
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
        componentOf(RowNote, ({ children, end }) => createElement("div", null, children, end)),
        componentOf(RowList, ({ children }) => createElement("ul", null, children)),
        componentOf(ValueRow, ({ label, description, control }) =>
          createElement("li", null, label, description, control),
        ),
        componentOf(ErrorLine, ({ text }) => createElement("div", { role: "alert" }, text)),
        componentOf(RowHeading, ({ children }) => createElement("h2", null, children)),
        componentOf(ActionRow, ({ label, disabled, onChoose }) =>
          createElement("button", { disabled, onClick: onChoose }, label),
        ),
        componentOf(NotAvailable, () => createElement("div", null, "Not available")),
      ]);
      app.serve(
        McpAdapterStatus,
        (_params, _principal, _admission, object) => {
          const current = object.writable<{
            status: AdapterStatus | null;
            links: Record<string, string>;
          }>({ status, links: {} });
          updateStatus = (next, links) => current.set({ status: next, links });
          return {
            status: object.derive([current], ([value]) => value.status),
            signInLinks: () => object.derive([current], ([value]) => value.links),
            startSignIn: async ({ serverName }) =>
              options?.startSignIn?.(serverName) ?? { authorizationUrl: "" },
            cancelSignIn: async ({ serverName }) => options?.cancelSignIn?.(serverName) ?? null,
            refresh: async () => options?.refresh?.() ?? null,
            reconnect: async () => options?.reconnect?.() ?? null,
          };
        },
        {
          admit: () =>
            constant(
              options?.denial === undefined ? allow({ granted: ["manage"] }) : deny(options.denial),
            ),
        },
      );
    });
    const loaded = await host.load(
      [
        { name: "translations", facet: translationsFacet() },
        { name: "pane", facet: page },
      ],
      context,
    );
    expect(loaded.failed).toEqual([]);
    const render = (key?: string) =>
      root.render(
        createElement(HostProvider, { host }, createElement(McpServersPane, { session, key })),
      );
    render();
    await exercise({
      window: dom.window,
      setStatus: (next, links = {}) => {
        assert(updateStatus);
        updateStatus(next, links);
      },
      render,
      unmount,
    });
    expect(errors).toEqual([]);
  } finally {
    try {
      unmount();
      await host.close(context);
      await setImmediate();
    } finally {
      dom.close();
    }
  }
}
