# Fitch MCP Adapter

Install the package on the Pi running your sessions:

```sh
pi-roam plugin install npm:@fitchmultz/pi-mcp-adapter
```

To use the adapter for every configured server, put `"plugins": { "off": ["pi.mcp"] }` in `pi.json`. Use `pi-roam paths` to find that file. Keep your adapter settings in `~/.pi/agent/fitch-mcp-adapter/mcp.json` or `.pi/fitch-mcp-adapter/mcp.json`. The `mcp` gateway can report status, search tools, call them, and read retained results after a session resumes.

For Radius or other Roam-managed servers, leave `pi.mcp` enabled. The adapter yields plain entries from Roam’s enabled machine and project files and verified matches for held servers. It keeps adapter-specific settings, separate accounts at the same URL, and servers whose targets differ or cannot be verified. If a tool namespace is already taken, the adapter assigns a distinct name such as `work_adapter`. Use the original server name in gateway calls.

Roam starts programs and sends HTTP requests from the conversation’s machine. When Pi has a public HTTPS address and its Auth plugin is available, the browser returns directly to Pi. Otherwise, use the adapter’s loopback or manual sign-in flow.
