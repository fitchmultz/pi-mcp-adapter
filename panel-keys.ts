import { keyText } from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  getSelectPageIndex,
  KeybindingsManager,
  matchesKey,
  setKeybindings,
  TUI_KEYBINDINGS,
  type KeyId,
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

const QUIT_KEY: KeyId = "ctrl+c";

function formatPanelKey(key: KeyId): string {
  const previous = getKeybindings();
  setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.confirm": key }));
  try {
    return keyText("tui.select.confirm");
  } finally {
    setKeybindings(previous);
  }
}

export function createPanelKeys(active: PanelKeybindings = getKeybindings()): PanelKeys {
  return {
    selectUp: (data) => active.matches(data, "tui.select.up"),
    selectDown: (data) => active.matches(data, "tui.select.down"),
    selectConfirm: (data) => active.matches(data, "tui.select.confirm"),
    back: (data) => !matchesKey(data, QUIT_KEY) && active.matches(data, "tui.select.cancel"),
    quit: (data) => matchesKey(data, QUIT_KEY),
    labels: () => ({
      navigate: [
        ...new Set([...active.getKeys("tui.select.up"), ...active.getKeys("tui.select.down")]),
      ]
        .map(formatPanelKey)
        .join("/"),
      confirm: active.getKeys("tui.select.confirm").map(formatPanelKey).join("/"),
      back: active
        .getKeys("tui.select.cancel")
        .filter((key) => key !== QUIT_KEY)
        .map(formatPanelKey)
        .join("/"),
      quit: formatPanelKey(QUIT_KEY),
    }),
    selectPage: (data, selectedIndex, itemCount, pageSize) =>
      itemCount === 0
        ? undefined
        : getSelectPageIndex(active, data, selectedIndex, itemCount, pageSize),
  };
}
