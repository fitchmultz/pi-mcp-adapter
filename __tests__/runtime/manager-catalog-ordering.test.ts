import { setImmediate } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { drainClientOperations } from "../../client-operations.ts";
import type { MetadataListChangedListener } from "../../server-connection.ts";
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
        const waitForList = (name: string) =>
          expect
            .poll(() =>
              list.mock.settledResults
                .filter((result) => result.type === "fulfilled")
                .map((result) => result.value),
            )
            .toContainEqual(
              expect.objectContaining({
                [catalog]: [expect.objectContaining({ name })],
              }),
            );
        const liveNames = () => manager.getConnection("demo")?.[catalog].map(({ name }) => name);
        const published: string[] = [];
        manager.setMetadataListChangedListener((server, reason) => {
          if (server === "demo" && reason === `${catalog}-list-changed`) {
            published.push(...(liveNames() ?? []));
          }
        });
        fixture.updateCatalogs("initial");
        if (stage === "startup") {
          fixture.delay(catalog === "tools" ? "resources/list" : "tools/list");
        }
        const connecting = manager.connect("demo", fixture.definition);
        void connecting.catch(() => undefined);
        let releaseOlder: (() => void) | undefined;
        try {
          await expect.poll(fixture.streamReady).toBe(true);
          await expect
            .poll(() =>
              stage === "startup"
                ? fixture.started()
                : manager.getConnection("demo")?.status === "connected",
            )
            .toBe(true);
          await waitForList("initial");
          expect(liveNames()).toEqual(stage === "startup" ? undefined : ["initial"]);
          if (reordered) {
            const older = fixture.holdNextCatalog(catalog);
            releaseOlder = older.release;
            fixture.updateCatalogs("older");
            fixture.notify(`notifications/${catalog}/list_changed`, {});
            await older.started;
          }
          fixture.updateCatalogs("latest");
          fixture.notify(`notifications/${catalog}/list_changed`, {});
          await waitForList("latest");
          const beforeRelease = stage === "startup" ? undefined : ["latest"];
          await expect.poll(liveNames).toEqual(beforeRelease);
          if (releaseOlder) {
            releaseOlder();
            await waitForList("older");
          }
          // The SDK delivers list-changed callbacks after the list promises settle.
          await setImmediate();
          expect(liveNames()).toEqual(beforeRelease);
          fixture.release();
          const connection = await connecting;
          const atConnect = liveNames();
          // Startup stages the refreshed resource index until its templates are fetched.
          await drainClientOperations(connection.client, "retire");
          const finalNames = liveNames();
          expect(stage === "startup" && catalog !== "resources" ? atConnect : finalNames).toEqual([
            "latest",
          ]);
          const observed = stage === "active" ? published : [...published, ...(finalNames ?? [])];
          expect(new Set(observed)).toEqual(new Set(["latest"]));
          expect(connection.resourceTemplatesStale).not.toBe(true);
          expect(connection.promptDiscoveryFailed).not.toBe(true);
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
      const metadataChanged = vi.fn<MetadataListChangedListener>();
      manager.setMetadataListChangedListener(metadataChanged);
      const original = await manager.connect("demo", old.definition);
      await expect.poll(old.streamReady).toBe(true);
      const held = old.holdNextCatalog(catalog);
      old.updateCatalogs("stale");
      old.notify(`notifications/${catalog}/list_changed`, {});
      try {
        await held.started;
        manager.retire("demo", original);
        replacement.updateCatalogs("replacement");
        await manager.connect("demo", replacement.definition);
        expect(original.client.transport).toBeDefined();
        held.release();
        await expect.poll(() => original.client.transport).toBeUndefined();
        const names = manager.getConnection("demo")?.[catalog].map(({ name }) => name);
        expect(names).toEqual(["replacement"]);
        expect(metadataChanged).not.toHaveBeenCalled();
      } finally {
        held.release();
      }
    });
  },
);
