import {
  lit,
  method,
  nul,
  obj,
  opt,
  Server,
  SessionId,
  str,
  union,
} from "@earendil-works/pi-roam/v1";
import { mcpAdapterPlugin } from "./plugin.ts";

const registration = obj({ registrationId: str() });

export const McpAdapterOAuthService = mcpAdapterPlugin.remote("oauth", {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    beginReturn: method(
      obj({ serverName: str(), expectedState: str({ min: 1 }) }),
      union([
        obj({ available: lit(false) }),
        obj({ available: lit(true), registrationId: str(), redirectUrl: str() }),
      ]),
    ),
    waitForReturn: method(
      registration,
      obj({
        code: opt(str()),
        state: opt(str()),
        iss: opt(str()),
        error: opt(str()),
        errorDescription: opt(str()),
      }),
    ),
    cancelReturn: method(registration, nul()),
  },
});
