import {
  getKeybindings,
  getSelectPageIndex,
  matchesKey,
  type KeybindingsManager,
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
  claimsKey: (key: KeyId) => boolean;
  labels: () => { navigate: string; confirm: string; back: string; quit: string };
  selectPage: (
    data: string,
    selectedIndex: number,
    itemCount: number,
    pageSize: number,
  ) => number | undefined;
}

const QUIT_KEY: KeyId = "ctrl+c";
const SELECT_KEYBINDINGS = [
  "tui.select.up",
  "tui.select.down",
  "tui.select.pageUp",
  "tui.select.pageDown",
  "tui.select.confirm",
  "tui.select.cancel",
] as const;

function formatPanelKey(key: KeyId): string {
  return process.platform === "darwin"
    ? key
        .split("+")
        .map((part) => (part.toLowerCase() === "alt" ? "option" : part))
        .join("+")
    : key;
}

export function createPanelKeys(active: PanelKeybindings = getKeybindings()): PanelKeys {
  return {
    selectUp: (data) => active.matches(data, "tui.select.up"),
    selectDown: (data) => active.matches(data, "tui.select.down"),
    selectConfirm: (data) => active.matches(data, "tui.select.confirm"),
    back: (data) => !matchesKey(data, QUIT_KEY) && active.matches(data, "tui.select.cancel"),
    quit: (data) => matchesKey(data, QUIT_KEY),
    claimsKey: (key) =>
      key === QUIT_KEY ||
      SELECT_KEYBINDINGS.some((binding) => active.getKeys(binding).includes(key)),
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
