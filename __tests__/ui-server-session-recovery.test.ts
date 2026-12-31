import assert from "node:assert/strict";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ConsentManager } from "../consent-manager.ts";
import type { UiServerOptions } from "../ui-server.ts";
import { createOAuthRecoveryFixture } from "./fixtures/oauth-recovery.ts";
import { connectUiPeer, openUiServer, postUi } from "./ui-server.fixtures.ts";

const callRoute = "/proxy/tools/call";
const tool = { name: "some_tool", arguments: {} };

async function setup() {
  const { wire, manager } = await connectUiPeer();
  const stale = manager.getConnection("test-server");
  assert(stale !== undefined);
  const consentManager = new ConsentManager();
  consentManager.registerDecision("test-server", true);
  const options = { manager, consentManager };
  const config = { mcpServers: { "test-server": wire.definition() } };
  wire.expired = true;
  return { wire, manager, stale, config, options };
}

async function requireAuth(fixture: Awaited<ReturnType<typeof setup>>) {
  const auth = await createOAuthRecoveryFixture("legacy", "test-server");
  onTestFinished(auth.dispose);
  auth.controls.protectedMethod = "initialize";
  fixture.manager.setOAuthRuntime(auth.runtime);
  fixture.config.mcpServers["test-server"] = auth.definition;
}

describe("UI server Streamable HTTP session recovery", () => {
  it("replays a terminated SDK session once and releases the in-flight work", async () => {
    const fixture = await setup();
    const counts: number[] = [];
    fixture.wire.beforeOperationReply = () => {
      const live = fixture.manager.getConnection("test-server");
      assert(live !== undefined);
      counts.push(
        fixture.manager.inFlightCount(fixture.stale),
        fixture.manager.inFlightCount(live),
      );
    };
    const handle = await openUiServer({ ...fixture.options, config: fixture.config });
    const res = await postUi(handle, callRoute, tool);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      result: { content: [{ type: "text", text: "tool result" }] },
    });
    expect(fixture.wire.calls.filter(({ method }) => method === "tools/call")).toEqual([
      { method: "tools/call", session: "session-1" },
      { method: "tools/call", session: "session-2" },
    ]);
    expect(counts).toEqual([0, 1]);
    const recovered = fixture.manager.getConnection("test-server");
    assert(recovered !== undefined);
    expect(fixture.manager.inFlightCount(recovered)).toBe(0);
  });

  it("returns auth guidance when the reconnect requires user authentication", async () => {
    const fixture = await setup();
    await requireAuth(fixture);
    const handle = await openUiServer({ ...fixture.options, config: fixture.config });
    const res = await postUi(handle, callRoute, tool);
    expect(res.status).toBe(401);
    const guidance: unknown = expect.stringContaining(
      'mcp({ action: "auth-start", server: "test-server" })',
    );
    expect(res.body).toEqual({ ok: false, error: guidance });
  });

  it("resumes the pending call through the supplied reauthentication callback", async () => {
    const fixture = await setup();
    await requireAuth(fixture);
    const onNeedsAuth = vi.fn<NonNullable<UiServerOptions["onNeedsAuth"]>>(async (name, signal) => {
      const definition = fixture.wire.definition();
      fixture.config.mcpServers["test-server"] = definition;
      fixture.wire.resultText = "after auth";
      const needsAuth = fixture.manager.getConnection(name);
      assert(needsAuth !== undefined);
      return fixture.manager.reconnect(name, definition, needsAuth, signal);
    });
    const handle = await openUiServer({ ...fixture.options, config: fixture.config, onNeedsAuth });
    const res = await postUi(handle, callRoute, tool);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      result: { content: [{ type: "text", text: "after auth" }] },
    });
    expect(onNeedsAuth).toHaveBeenCalledExactlyOnceWith("test-server", expect.any(AbortSignal));
    expect(fixture.wire.calls.filter(({ method }) => method === "tools/call")).toEqual([
      { method: "tools/call", session: "session-1" },
      { method: "tools/call", session: "session-2" },
    ]);
  });

  it("does not attempt recovery without server config", async () => {
    const fixture = await setup();
    const handle = await openUiServer(fixture.options);
    const res = await postUi(handle, callRoute, tool);
    expect(res.status).toBe(500);
    expect(fixture.wire.calls.filter(({ method }) => method === "tools/call")).toEqual([
      { method: "tools/call", session: "session-1" },
    ]);
    expect(fixture.wire.session).toBe(1);
  });

  it("returns 410 when closing the UI cancels an in-flight SDK request", async () => {
    const fixture = await setup();
    fixture.wire.expired = false;
    const handle = await openUiServer(fixture.options);
    fixture.wire.beforeOperationReply = () => handle.close("viewer-closed");
    const res = await postUi(handle, callRoute, tool);
    expect(res.status).toBe(410);
    expect(res.body).toEqual({ ok: false, error: "UI session is closed" });
    expect(fixture.manager.inFlightCount(fixture.stale)).toBe(0);
  });
});
