import { type DOMWindow, JSDOM } from "jsdom";
import { vi } from "vitest";

export function createRoamDom(): { readonly window: DOMWindow; readonly close: () => void } {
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
  return {
    window: dom.window,
    close(): void {
      try {
        dom.window.close();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  };
}
