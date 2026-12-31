import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { messages } from "../../roam/messages.ts";
import type { AdapterStatus } from "../../roam/status-contract.ts";
import { paneButton, readyPane, withPane } from "./roam-web-pane-harness.ts";

describe("MCP status pane", () => {
  it.each([
    { status: null, label: "offline" },
    { status: { kind: "starting" }, label: "loading" },
  ] as const)("shows $label without a retry action", async ({ status, label }) => {
    await withPane(status, async () => {
      await vi.waitFor(() => expect(document.body.textContent).toContain(messages(label)));
      expect(document.querySelector("button")).toBeNull();
    });
  });

  it.each([
    { status: { kind: "failed" }, label: "startupFailed" },
    { status: { kind: "unavailable" }, label: "machineUnavailable" },
    { status: readyPane(), label: "empty" },
  ] as const)("shows $label and surfaces a refresh failure", async ({ status, label }) => {
    await withPane(
      status,
      async () => {
        await vi.waitFor(() => expect(document.body.textContent).toContain(messages(label)));
        expect(document.body.textContent).not.toContain(messages("offline"));
        const refresh = await paneButton(messages("refresh"));
        refresh.click();
        await vi.waitFor(() => {
          expect(document.body.textContent).toContain("Refresh failed");
        });
      },
      {
        refresh: async () => {
          throw new Error("Refresh failed");
        },
      },
    );
  });

  it("shows reconnect failures on connected rows and clears them on retry", async () => {
    const reconnect = vi
      .fn<() => Promise<null>>()
      .mockRejectedValueOnce(new Error("Reconnect failed"))
      .mockResolvedValueOnce(null);
    await withPane(
      {
        kind: "ready",
        servers: [
          {
            name: "remote",
            status: "connected",
            toolCount: 1,
            resourceCount: 0,
            supportsAuth: false,
            managedBy: "adapter",
          },
        ],
        connectedCount: 1,
        totalTools: 1,
        updatedAt: 1,
      },
      async () => {
        const button = await vi.waitFor(() => {
          const result = document.querySelector<HTMLButtonElement>(
            'button[aria-label="Reconnect · remote"]',
          );
          assert(result);
          return result;
        });
        button.click();
        await vi.waitFor(() =>
          expect(document.querySelector('[role="alert"]')?.textContent).toBe("Reconnect failed"),
        );
        button.click();
        await vi.waitFor(() => {
          expect(reconnect).toHaveBeenCalledTimes(2);
          expect(document.querySelector('[role="alert"]')).toBeNull();
        });
      },
      { reconnect },
    );
  });

  it.each(["connection recovery", "a reported server error"] as const)(
    "clears a stale reconnect error after %s",
    async (change) => {
      const row = {
        name: "remote",
        status: "failed",
        toolCount: 0,
        resourceCount: 0,
        supportsAuth: false,
        managedBy: "adapter",
      } as const;
      const initial: AdapterStatus = {
        kind: "ready",
        servers: [row],
        connectedCount: 0,
        totalTools: 0,
        updatedAt: 1,
      };
      await withPane(
        initial,
        async ({ setStatus }) => {
          const button = await vi.waitFor(() => {
            const result = document.querySelector<HTMLButtonElement>(
              'button[aria-label="Reconnect · remote"]',
            );
            assert(result);
            return result;
          });
          button.click();
          await vi.waitFor(() =>
            expect(document.querySelector('[role="alert"]')?.textContent).toBe("Reconnect failed"),
          );

          const recovered = change === "connection recovery";
          const reportedRow = { ...row, status: recovered ? ("connected" as const) : row.status };
          const error = recovered ? undefined : "Server reported a failure";
          const updated = { ...initial, connectedCount: recovered ? 1 : 0 };
          setStatus({
            ...updated,
            servers: [error === undefined ? reportedRow : { ...reportedRow, error }],
            updatedAt: 2,
          });
          await vi.waitFor(() =>
            expect(document.querySelector('[role="alert"]')?.textContent).toBe(error),
          );
          setStatus({
            ...updated,
            servers: [{ ...reportedRow, description: "New server report" }],
            updatedAt: 3,
          });
          await vi.waitFor(() => {
            expect(document.body.textContent).toContain("New server report");
            expect(document.querySelector('[role="alert"]')).toBeNull();
          });
        },
        {
          reconnect: async () => {
            throw new Error("Reconnect failed");
          },
        },
      );
    },
  );

  it("clears a failed refresh beneath a recovered ready server list", async () => {
    await withPane(
      { kind: "failed" },
      async ({ setStatus }) => {
        await vi.waitFor(() =>
          expect(document.body.textContent).toContain(messages("startupFailed")),
        );
        const button = document.querySelector("button");
        assert(button);
        button.click();
        await vi.waitFor(() =>
          expect(document.body.textContent).toContain("Refresh could not recover"),
        );
        setStatus({
          kind: "ready",
          servers: [
            {
              name: "remote",
              status: "connected",
              toolCount: 1,
              resourceCount: 0,
              supportsAuth: false,
              managedBy: "adapter",
            },
          ],
          totalTools: 1,
          connectedCount: 1,
          updatedAt: 2,
        });
        await vi.waitFor(() => expect(document.body.textContent).toContain("remote"));
        expect(document.body.textContent).not.toContain(messages("startupFailed"));
        expect(document.body.textContent).not.toContain(messages("offline"));
        expect(document.querySelector('[role="alert"]')).toBeNull();
      },
      {
        refresh: async () => {
          throw new Error("Refresh could not recover");
        },
      },
    );
  });

  it("keeps a refresh failure after a ready status update", async () => {
    const refresh = Promise.withResolvers<null>();
    const ready = (updatedAt: number, totalTools: number): AdapterStatus => ({
      kind: "ready",
      servers: [
        {
          name: "remote",
          status: "connected",
          toolCount: totalTools,
          resourceCount: 0,
          supportsAuth: false,
          managedBy: "adapter",
        },
      ],
      totalTools,
      connectedCount: 1,
      updatedAt,
    });
    await withPane(
      ready(1, 1),
      async ({ setStatus }) => {
        await vi.waitFor(() => expect(document.body.textContent).toContain("1 tool"));
        const button = document.querySelector("button");
        assert(button);
        button.click();
        setStatus(ready(2, 2));
        await vi.waitFor(() => expect(document.body.textContent).toContain("2 tools"));
        refresh.reject(new Error("refresh failed"));
        await vi.waitFor(() => expect(document.body.textContent).toContain("refresh failed"));
        expect(document.querySelector('[role="alert"]')?.textContent).toBe("refresh failed");
      },
      { refresh: () => refresh.promise },
    );
  });

  it("shows the native unavailable state instead of the offline placeholder", async () => {
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await withPane(
        null,
        async () => {
          await vi.waitFor(() => expect(document.body.textContent).toContain("Not available"));
          expect(document.body.textContent).not.toContain(messages("offline"));
        },
        { denial: "No access to this session" },
      );
    } finally {
      reported.mockRestore();
    }
  });
});
