import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { PlugConnectIcon, plugin, thingPage } from "@earendil-works/pi-roam/v1/web";
import { SessionParts, sidePart, toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { messages } from "./messages.ts";
import { mcpAdapterPlugin } from "./plugin.ts";
import { McpAdapterSettingsKind, SETTINGS_UI_READ } from "./settings-contract.ts";
import { McpAdapterSettings, McpAdapterSettingsMake } from "./settings-ui.tsx";
import { McpServersPane } from "./status-pane.tsx";
import { toolCards } from "./tool-cards.ts";

const servers = plugin(mcpAdapterPlugin.name).sidePart<undefined>("servers");

export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  thingPage(self, McpAdapterSettingsKind, {
    title: messages.message("kindTitle"),
    icon: PlugConnectIcon,
    views: [],
    configuration: true,
    make: { component: McpAdapterSettingsMake },
    settings: { component: McpAdapterSettings, read: SETTINGS_UI_READ },
  });
  for (const [name, card] of Object.entries(toolCards)) {
    toolCard(self, name, card);
  }
  self.contribute(SessionParts, [
    sidePart({
      token: servers,
      title: messages.message("title"),
      icon: PlugConnectIcon,
      component: McpServersPane,
    }),
  ]);
});
