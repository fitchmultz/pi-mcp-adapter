import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import type { OAuthReturnHandler } from "@earendil-works/pi-roam/v1/server/auth";
import { describe, expect, it, vi } from "vitest";
import { messages } from "../../roam/messages.ts";
import { oauthServer, readyStatus, withStatus } from "./roam-web-worker-harness.ts";

const target = { serverName: "work" };

async function followProvider(url: string): Promise<URL> {
  const response = await fetch(url, { redirect: "manual" });
  const location = response.headers.get("location");
  assert(location !== null);
  return new URL(location);
}

function deliver(receiver: OAuthReturnHandler, url: URL) {
  return receiver.receive({ origin: url.origin, path: url.pathname, query: url.searchParams });
}

describe("live status sign-in", () => {
  it("reconnects after client credentials without waiting for a browser callback", async () => {
    await withStatus(
      (wire) => ({
        work: {
          ...oauthServer(wire),
          oauth: { grantType: "client_credentials", clientId: "machine", clientSecret: "fixture" },
        },
      }),
      async (board, { wire }) => {
        expect(await board.startSignIn(target, context)).toEqual({ authorizationUrl: "" });
        await vi.waitFor(() => {
          expect(readyStatus(board.status.value).connectedCount).toBe(1);
          expect(readyStatus(board.status.value).servers[0]?.signingIn).toBeUndefined();
        });
        expect(board.signInLinks?.value).toEqual({});
        expect(wire.exchanges.map((entry) => entry.get("grant_type"))).toEqual([
          "client_credentials",
        ]);
        expect(wire.requests).toContainEqual(
          expect.objectContaining({ method: "tools/list", token: "issued-1" }),
        );
      },
    );
  });

  it.each(["after start replies", "while publishing the link"])(
    "cancels a sign-in %s and accepts a fresh callback",
    async (timing) => {
      await withStatus(
        (wire) => ({ work: oauthServer(wire) }),
        async (board, { receiver, wire }) => {
          assert(receiver);
          await board.reconnect(target, context);
          const row = () => readyStatus(board.status.value).servers[0];
          await vi.waitFor(() => expect(row()?.status).toBe("needs-auth"));
          const links = board.signInLinks;
          assert(links);
          const started = board.startSignIn(target, context).then(
            ({ authorizationUrl }) => ({ authorizationUrl }),
            (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
          );
          if (timing === "after start replies") {
            await started;
          }
          await until(links, (value) => typeof value["work"] === "string", context);
          const abandoned = links.value["work"];
          assert(abandoned !== undefined);
          expect(row()?.signingIn).toBe(true);

          await board.cancelSignIn(target, context);
          expect(await started).toEqual(
            timing === "after start replies"
              ? { authorizationUrl: abandoned }
              : { error: messages("signInFailed") },
          );
          await vi.waitFor(() => {
            expect(row()).toMatchObject({ status: "needs-auth" });
            expect(row()?.signingIn).toBeUndefined();
            expect(row()?.error).toBeUndefined();
            expect(links.value).toEqual({});
          });
          expect(deliver(receiver, await followProvider(abandoned))).toBe("invalid");

          const fresh = await board.startSignIn(target, context);
          expect(fresh.authorizationUrl).not.toBe(abandoned);
          expect(deliver(receiver, await followProvider(fresh.authorizationUrl))).toBe("received");
          await vi.waitFor(() => {
            expect(row()?.status).toBe("connected");
            expect(row()?.signingIn).toBeUndefined();
            expect(links.value).toEqual({});
          });
          expect(wire.exchanges).toHaveLength(1);
        },
      );
    },
  );

  it("keeps the URL when the callback completes before the caller awaits start", async () => {
    await withStatus(
      (wire) => ({ work: oauthServer(wire) }),
      async (board, { receiver, wire }) => {
        assert(receiver);
        await board.reconnect(target, context);
        const row = () => readyStatus(board.status.value).servers[0];
        await vi.waitFor(() => expect(row()?.status).toBe("needs-auth"));
        const links = board.signInLinks;
        assert(links);
        const start = board.startSignIn(target, context);
        await until(links, (value) => typeof value["work"] === "string", context);
        const url = links.value["work"];
        assert(url !== undefined);
        expect(deliver(receiver, await followProvider(url))).toBe("received");
        expect(await start).toEqual({ authorizationUrl: url });
        await vi.waitFor(() => {
          expect(row()?.status).toBe("connected");
          expect(row()?.signingIn).toBeUndefined();
          expect(links.value).toEqual({});
        });
        expect(wire.exchanges).toHaveLength(1);
      },
    );
  });

  it.each(["denied", "missing issuer"])(
    "starts a fresh flow on the next click after %s",
    async (failure) => {
      await withStatus(
        (wire) => ({ work: oauthServer(wire) }),
        async (board, { receiver, wire }) => {
          assert(receiver);
          await board.reconnect(target, context);
          const row = () => readyStatus(board.status.value).servers[0];
          await vi.waitFor(() => expect(row()?.status).toBe("needs-auth"));
          const click = async (): Promise<URL> => {
            const { authorizationUrl } = await board.startSignIn(target, context);
            expect(board.signInLinks?.value["work"]).toBe(authorizationUrl);
            return followProvider(authorizationUrl);
          };
          const first = await click();
          first.searchParams.delete("iss");
          if (failure === "denied") {
            first.searchParams.delete("code");
            first.searchParams.set("error", "access_denied");
          }
          expect(deliver(receiver, first)).toBe(failure === "denied" ? "denied" : "received");
          await vi.waitFor(() => {
            expect(row()?.signingIn).toBeUndefined();
            expect(row()?.error).toBeDefined();
            expect(board.signInLinks?.value).toEqual({});
          });
          expect(wire.exchanges).toHaveLength(0);
          expect(deliver(receiver, first)).toBe("invalid");
          const fresh = await click();
          expect(fresh.searchParams.get("state")).not.toBe(first.searchParams.get("state"));
          expect(deliver(receiver, fresh)).toBe("received");
          await vi.waitFor(() => {
            expect(row()?.status).toBe("connected");
            expect(row()?.signingIn).toBeUndefined();
            expect(row()?.error).toBeUndefined();
            expect(board.signInLinks?.value).toEqual({});
          });
          expect(wire.exchanges).toHaveLength(1);
        },
      );
    },
  );

  it("completes sign-in through the local callback when no external receiver is installed", async () => {
    await withStatus(
      (wire) => ({ work: oauthServer(wire) }),
      async (board, { wire }) => {
        await board.reconnect(target, context);
        const row = () => readyStatus(board.status.value).servers[0];
        await vi.waitFor(() => expect(row()?.status).toBe("needs-auth"));
        const { authorizationUrl } = await board.startSignIn(target, context);
        expect(new URL(authorizationUrl).searchParams.get("redirect_uri")).toMatch(
          /^http:\/\/localhost:\d+\/callback$/u,
        );
        const callback = await followProvider(authorizationUrl);
        expect(callback.origin).toMatch(/^http:\/\/localhost:\d+$/u);
        expect((await fetch(callback)).status).toBe(200);
        await vi.waitFor(() => {
          expect(row()?.status).toBe("connected");
          expect(row()?.signingIn).toBeUndefined();
        });
        expect(wire.exchanges).toHaveLength(1);
      },
      { callback: "local" },
    );
  });
});
