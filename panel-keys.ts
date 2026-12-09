import { keyText } from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  getSelectPageIndex,
  matchesKey,
  setKeybindings,
  type Keybinding,
  type KeybindingsManager,
} from "@earendil-works/pi-tui";

/** Keybindings manager accepted by adapter panels (`@earendil-works/pi-tui` or Pi's subclass). */
export type PanelKeybindings = KeybindingsManager;

/**
 * Resolve selection keys from the host, keeping Ctrl+C reserved for closing
 * the entire panel rather than backing out of its current screen.
 */
export interface PanelKeys {
  selectUp: (data: string) => boolean;
  selectDown: (data: string) => boolean;
  selectConfirm: (data: string) => boolean;
  back: (data: string) => boolean;
  quit: (data: string) => boolean;
  labels: () => { navigate: string; confirm: string; back: string; quit: string };
  selectPage: (
    data: string,
    selectedIndex: number,
    itemCount: number,
    pageSize: number,
  ) => number | undefined;
}

const QUIT_KEY = "ctrl+c";

function activeKeyParts(active: PanelKeybindings, binding: Keybinding): string[] {
  const previous = getKeybindings();
  if (previous === active) {
    return keyText(binding).split("/").filter(Boolean);
  }
  setKeybindings(active);
  try {
    return keyText(binding).split("/").filter(Boolean);
  } finally {
    setKeybindings(previous);
  }
}

export function createPanelKeys(active: PanelKeybindings = getKeybindings()): PanelKeys {
  const quitDisplay =
    process.platform === "darwin" ? QUIT_KEY.replace(/\balt\b/gi, "option") : QUIT_KEY;
  return {
    selectUp: (data) => active.matches(data, "tui.select.up"),
    selectDown: (data) => active.matches(data, "tui.select.down"),
    selectConfirm: (data) => active.matches(data, "tui.select.confirm"),
    back: (data) => !matchesKey(data, QUIT_KEY) && active.matches(data, "tui.select.cancel"),
    quit: (data) => matchesKey(data, QUIT_KEY),
    labels: () => ({
      navigate: [
        ...new Set([
          ...activeKeyParts(active, "tui.select.up"),
          ...activeKeyParts(active, "tui.select.down"),
        ]),
      ].join("/"),
      confirm: activeKeyParts(active, "tui.select.confirm").join("/"),
      back: active
        .getKeys("tui.select.cancel")
        .flatMap((raw, index) =>
          raw === QUIT_KEY ? [] : [activeKeyParts(active, "tui.select.cancel")[index] ?? raw],
        )
        .join("/"),
      quit: quitDisplay,
    }),
    selectPage: (data, selectedIndex, itemCount, pageSize) =>
      itemCount === 0
        ? undefined
        : getSelectPageIndex(active, data, selectedIndex, itemCount, pageSize),
  };
}
