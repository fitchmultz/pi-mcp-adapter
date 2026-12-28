import type { PanelKeybindings } from "./panel-keys.ts";
import type { McpConfigValidationError, ImportKind } from "./types.ts";
import type { ConfigWritePreview, KnownServerPreset, McpDiscoverySummary } from "./config.ts";
import type { PanelThemeInput } from "./mcp-panel-text.ts";
import type { McpOnboardingState } from "./onboarding-state.ts";

export interface SetupPanelCallbacks {
  previewImports: (imports: ImportKind[]) => ConfigWritePreview;
  previewStarterProject: () => ConfigWritePreview;
  previewRepoPrompt: () => ConfigWritePreview | null;
  previewKnownServer: (preset: KnownServerPreset) => ConfigWritePreview;
  adoptImports: (imports: ImportKind[]) => Promise<{ added: ImportKind[]; path: string }>;
  scaffoldProjectConfig: () => Promise<{ path: string }>;
  addRepoPrompt: () => Promise<{ path: string; serverName: string }>;
  addKnownServer: (preset: KnownServerPreset) => Promise<{ path: string; serverName: string }>;
  openPath: (path: string) => Promise<void>;
  markSetupCompleted: () => void;
  refreshDiscovery?: () => McpDiscoverySummary;
}

export interface SetupPanelOptions {
  onboardingState: McpOnboardingState;
  keybindings?: PanelKeybindings;
  theme?: PanelThemeInput;
  configErrors?: readonly McpConfigValidationError[];
}

export type Screen = "actions" | "imports" | "paths";

type ActionId =
  | "adopt-imports"
  | "view-example"
  | "show-precedence"
  | "open-paths"
  | "add-repoprompt"
  | "add-known-server"
  | "scaffold-project"
  | "close";

export interface Action {
  id: ActionId;
  label: string;
  description: string;
  preset?: KnownServerPreset;
}
