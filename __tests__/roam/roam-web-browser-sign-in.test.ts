import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { messages } from "../../roam/messages.ts";
import { openProviderTab } from "../../roam/provider-tab.ts";
import { paneButton, readyPane, withPane } from "./roam-web-pane-harness.ts";

const url = "https://login.example/authorize";
const work = {
  name: "Work",
  status: "needs-auth",
  toolCount: 0,
  resourceCount: 0,
  supportsAuth: true,
  managedBy: "adapter",
} as const;

function blankTab() {
  return {
    opener: {},
    closed: false,
    location: { href: "about:blank" },
    close: vi.fn<() => void>(),
  };
}

describe("sign-in from a browser gesture", () => {
  it.each(["blocked by the browser", "closed before the link arrives"])(
    "keeps the live sign-in link when the popup is %s",
    async (popup) => {
      const started = Promise.withResolvers<string>();
      const reply = Promise.withResolvers<{ authorizationUrl: string }>();
      await withPane(
        readyPane(work),
        async ({ render, setStatus, window }) => {
          const tab = blankTab();
          const open = vi.fn<() => ReturnType<typeof blankTab> | null>(() =>
            popup === "blocked by the browser" ? null : tab,
          );
          Object.defineProperty(window, "open", { value: open, configurable: true });
          const signIn = await paneButton("Sign in · Work");
          signIn.click();
          expect(open).toHaveBeenCalledWith("about:blank", "_blank");
          expect(await started.promise).toBe("Work");
          tab.closed = true;
          setStatus(readyPane({ ...work, signingIn: true }), { Work: url });
          reply.resolve({ authorizationUrl: url });
          const published = await vi.waitFor(() => {
            const link = document.querySelector('a[aria-label="Open sign-in page · Work"]');
            expect(link?.getAttribute("href")).toBe(url);
            expect(document.querySelector("li [role=status]")?.textContent).toBe(
              messages("signInTabBlocked", "Work"),
            );
            return link;
          });
          await paneButton("Cancel sign-in · Work");
          render("reopened");
          await vi.waitFor(() => {
            expect(published?.isConnected).toBe(false);
            expect(document.querySelector("a")?.href).toBe(url);
          });
        },
        {
          startSignIn: (name) => {
            started.resolve(name);
            return reply.promise;
          },
        },
      );
    },
  );

  it("cancels the pending tab and ignores a late sign-in reply", async () => {
    const started = Promise.withResolvers<string>();
    const cancelled = Promise.withResolvers<string>();
    const reply = Promise.withResolvers<{ authorizationUrl: string }>();
    await withPane(
      readyPane(work),
      async ({ setStatus, window }) => {
        const tab = blankTab();
        Object.defineProperty(window, "open", { value: () => tab, configurable: true });
        (await paneButton("Sign in · Work")).click();
        expect(await started.promise).toBe("Work");
        setStatus(readyPane({ ...work, signingIn: true }), { Work: url });
        (await paneButton("Cancel sign-in · Work")).click();
        expect(tab.close).toHaveBeenCalledOnce();
        expect(await cancelled.promise).toBe("Work");
        setStatus(readyPane(work));
        await paneButton("Sign in · Work");
        reply.resolve({ authorizationUrl: url });
        await setImmediate();
        expect(tab.location.href).toBe("about:blank");
        expect(document.querySelector("a, [role=alert]")).toBeNull();
      },
      {
        startSignIn: (name) => {
          started.resolve(name);
          return reply.promise;
        },
        cancelSignIn: async (name) => {
          cancelled.resolve(name);
          return null;
        },
      },
    );
  });

  it("reserves an opener-free tab before starting authorization and navigates it", async () => {
    const tab = blankTab();
    const open = vi.fn<() => ReturnType<typeof blankTab>>(() => tab);
    vi.stubGlobal("window", { open });
    try {
      const attempt = openProviderTab(async () => {
        expect(open).toHaveBeenCalledWith("about:blank", "_blank");
        expect(tab.opener).toBeNull();
        return url;
      });
      await expect(attempt.link).resolves.toBe(url);
      expect(tab.location.href).toBe(url);
      expect(tab.close).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["no browser callback required", "unmount before authorization replies"])(
    "closes the blank popup on %s",
    async (outcome) => {
      const tab = blankTab();
      const reply = Promise.withResolvers<{ authorizationUrl: string }>();
      await withPane(
        readyPane(work),
        async ({ unmount, window }) => {
          Object.defineProperty(window, "open", { value: () => tab, configurable: true });
          (await paneButton("Sign in · Work")).click();
          if (outcome === "unmount before authorization replies") {
            unmount();
          }
          reply.resolve({
            authorizationUrl: outcome === "no browser callback required" ? "" : url,
          });
          await vi.waitFor(() => expect(tab.close).toHaveBeenCalledOnce());
          await setImmediate();
          expect(tab.location.href).toBe("about:blank");
        },
        { startSignIn: () => reply.promise },
      );
    },
  );
});
