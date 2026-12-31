import { setImmediate } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { connectionTestContext } from "./fixtures/connection-test-context.ts";

const methods = { tools: "listTools", resources: "listResources", prompts: "listPrompts" } as const;
const capabilities = {
  tools: { listChanged: true },
  resources: { listChanged: true },
  prompts: { listChanged: true },
};

describe.each(["tools", "resources", "prompts"] as const)(
  "%s catalog refresh ordering",
  (catalog) => {
    it.each([
      { stage: "startup", reordered: false },
      { stage: "startup", reordered: true },
      { stage: "active", reordered: true },
    ])(
      "preserves the newest refresh during $stage (reordered=$reordered)",
      async ({ stage, reordered }) => {
        const t = await connectionTestContext();
        const fixture = await t.wire({ legacy: true, inbound: true, capabilities });
        const manager = t.manager();
        const list = vi.spyOn(Client.prototype, methods[catalog]);
        if (stage === "startup") {
          fixture.delay(catalog === "tools" ? "resources/list" : "tools/list");
        }
        const connecting = manager.connect("demo", fixture.definition);
        void connecting.catch(() => undefined);
        let releaseOlder: (() => void) | undefined;
        const settled = () =>
          list.mock.settledResults.filter(({ type }) => type === "fulfilled").length;
        try {
          await expect.poll(fixture.streamReady).toBe(true);
          await expect
            .poll(() =>
              stage === "startup"
                ? fixture.started()
                : manager.getConnection("demo")?.status === "connected",
            )
            .toBe(true);
          await expect.poll(settled).toBe(1);
          if (reordered) {
            const older = fixture.holdNextCatalog(catalog);
            releaseOlder = older.release;
            fixture.updateCatalogs("older");
            fixture.notify(`notifications/${catalog}/list_changed`, {});
            await older.started;
          }
          fixture.updateCatalogs("latest");
          fixture.notify(`notifications/${catalog}/list_changed`, {});
          await expect.poll(settled).toBe(2);
          releaseOlder?.();
          await expect.poll(settled).toBe(reordered ? 3 : 2);
          // The SDK runs the list-changed callbacks after the native list promises settle.
          await setImmediate();
          fixture.release();
          expect((await connecting)[catalog]).toEqual([
            expect.objectContaining({ name: "latest" }),
          ]);
        } finally {
          releaseOlder?.();
          fixture.release();
          await connecting.catch(() => undefined);
        }
      },
    );

    it("does not let a retired client's delayed response overwrite its replacement", async () => {
      const t = await connectionTestContext();
      const old = await t.wire({ legacy: true, inbound: true, capabilities });
      const replacement = await t.wire({ legacy: true, inbound: true, capabilities });
      const manager = t.manager();
      const list = vi.spyOn(Client.prototype, methods[catalog]);
      const original = await manager.connect("demo", old.definition);
      await expect.poll(old.streamReady).toBe(true);
      const held = old.holdNextCatalog(catalog);
      old.updateCatalogs("stale");
      old.notify(`notifications/${catalog}/list_changed`, {});
      try {
        await held.started;
        manager.retire("demo", original);
        replacement.updateCatalogs("replacement");
        const current = await manager.connect("demo", replacement.definition);
        held.release();
        await expect
          .poll(() => list.mock.settledResults.filter(({ type }) => type !== "incomplete"))
          .toHaveLength(3);
        await setImmediate();
        expect(current[catalog]).toEqual([expect.objectContaining({ name: "replacement" })]);
      } finally {
        held.release();
      }
    });
  },
);
