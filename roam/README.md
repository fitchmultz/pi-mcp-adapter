# Fitch MCP Adapter

Install the package on the Pi running your sessions:

```sh
pi-roam plugin install npm:@fitchmultz/pi-mcp-adapter
```

## Global Settings

Open **Global Settings -> Tools and plugins -> Fitch MCP Adapter** to inspect and edit adapter settings or add workspace overrides natively in Pi Roam:

- **Configured MCP servers:** Add, edit, and remove HTTP or stdio MCP servers directly in Settings. Bearer tokens, secret headers, and secret environment variables are stored encrypted in Pi Secrets on the server and are never exposed in thing state, `pi.json`, logs, or browser DOM. Servers configured in Settings merge on top of discovered `mcp.json` servers and remain managed by Fitch MCP Adapter even when `pi.mcp` is enabled.
- **Adapter-wide settings:** Every field is optional and defaults to unset (`Default`), keeping the value from `mcp.json` or the adapter default. Settings can also be managed and locked through `pi.json` under `kinds["fitchmultz.mcpadapter.settings"]`.

## Config Files and `pi.mcp` Coexistence

To use the adapter for every configured server, put `"plugins": { "off": ["pi.mcp"] }` in `pi.json`. Use `pi-roam paths` to find that file. Keep file-based adapter settings in `~/.pi/agent/fitch-mcp-adapter/mcp.json` or `.pi/fitch-mcp-adapter/mcp.json`. The `mcp` gateway can report status, search tools, call them, and read retained results after a session resumes.

For Radius or other Roam-managed servers, leave `pi.mcp` enabled. The adapter yields plain entries from Roam’s enabled machine and project files and verified matches for held servers. It keeps Settings-configured servers, adapter-specific settings, separate accounts at the same URL, and servers whose targets differ or cannot be verified. If a tool namespace is already taken, the adapter assigns a distinct name such as `work_adapter`. Use the original server name in gateway calls.

Roam starts programs and sends HTTP requests from the conversation’s machine. When Pi has a public HTTPS address and its Auth plugin is available, the browser returns directly to Pi. Otherwise, use the adapter’s loopback or manual sign-in flow.
