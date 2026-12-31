import { describe, expect, it, onTestFinished, vi } from "vitest";
import { executeResourceList } from "../../resource-tools.ts";
import { firstText, proxyRuntimeState } from "../fixtures/proxy-runtime.ts";
import { createTestState } from "../test-state.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";

describe("MCP resource list visibility", () => {
  it("does not treat inherited properties as servers", async () => {
    const state = createTestState();
    onTestFinished(() => state.owner.stop());

    const result = await executeResourceList(state, { server: "toString" });
    expect(result.details).toMatchObject({ error: "server_not_found" });
  });

  it.each([
    { change: { disabled: true }, expected: { error: "server_disabled" } },
    { change: { exposeResources: false }, expected: { items: [] } },
  ])(
    "does not expose results after changing visibility to $change during a refresh",
    async ({ change, expected }) => {
      const uri = "file:///secret.txt";
      const { state } = await proxyRuntimeState({
        listResources: () => ({ resources: [{ uri, name: "secret" }] }),
      });
      const definition = requireValue(state.config.mcpServers["demo"]);
      const initial = await executeResourceList(state, { server: "demo" });
      expect(initial.details).toMatchObject({ items: [{ uri }] });

      const started = Promise.withResolvers<undefined>();
      const refresh = Promise.withResolvers<undefined>();
      vi.spyOn(state.manager, "refreshStaleResourceCatalogs").mockImplementationOnce(async () => {
        started.resolve(undefined);
        await refresh.promise;
      });
      onTestFinished(() => refresh.resolve(undefined));
      const pending = executeResourceList(state, { server: "demo" });
      await started.promise;
      state.config.mcpServers["demo"] = { ...definition, ...change };
      refresh.resolve(undefined);

      const result = await pending;
      expect(result.details).toMatchObject(expected);
      expect(firstText(result)).not.toContain(uri);
    },
  );
});
