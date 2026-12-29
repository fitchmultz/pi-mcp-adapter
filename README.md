# Fitch MCP Adapter

Connect [Pi](https://github.com/earendil-works/pi) to browsers, databases and APIs through MCP servers. Pi can search hundreds of tools without filling your conversation with instructions for every one.

![Pi discovers tools, calls a local or remote server and returns results.](https://raw.githubusercontent.com/fitchmultz/pi-mcp-adapter/main/.github/readme/mcp-flow.png)

## Install and start

Use Pi 1.9.0+ and Node.js 26.13.1+ (tested and supported). The package's `engines.node` range does not block installing on Node 24, but Node 24 has no support guarantee and is not tested in CI. Install one adapter per Pi host and restart any open sessions.

```bash
pi install npm:@fitchmultz/pi-mcp-adapter
pi
```

Run `/mcp setup` to add a server or import settings from another app. You can review the changes before saving. The original files stay untouched.

For example, to let Pi use Chrome DevTools, add this to a new `.mcp.json` in your project:

```json
{
  "mcpServers": {
    "chrome-devtools": {
      "command": "npx",
      "args": ["-y", "chrome-devtools-mcp"]
    }
  }
}
```

Review the command before trusting the project: servers can run programs and access accounts. Run `/reload`, then ask Pi:

> Use Chrome DevTools to take a screenshot of the current page.

## Common commands

- `/mcp` opens the server panel. Pin tools you use often so they're available at startup.
- `/mcp status` shows which servers are connected. Use `/mcp tools` to see what they offer.
- `/mcp-auth` starts sign-in. Use `/mcp logout <server>` to sign out.
- `/mcp doctor` helps diagnose configuration and sign-in problems.

Servers can also share files, prompts, skills and interactive apps. Run `/mcp prompts` to find prompts or try the [interactive visualizer](https://github.com/fitchmultz/pi-mcp-adapter/blob/main/examples/interactive-visualizer/README.md). Use [tool approvals](https://github.com/fitchmultz/pi-mcp-adapter/blob/main/docs/reference.md#tool-approval) to ask before sensitive calls.

## Compatibility and privacy

Supports Official Pi and Fitch Pi across base `pi-coding-agent`, `@earendil-works/pi-durable` (`@fitchmultz/pi-mcp-adapter/durable`), and `@earendil-works/pi-roam` (bundled `roam/` Chord plugin `fitchmultz.mcpadapter`). Tested on macOS, Linux and Android/Termux. Windows support is best-effort. On Android, prefer the npm package; [source builds](https://github.com/fitchmultz/pi-mcp-adapter/blob/main/docs/development.md#androidtermux-source-builds) need a native compiler.

OAuth requires an available OS credential store; see [Token Storage](https://github.com/fitchmultz/pi-mcp-adapter/blob/main/OAUTH.md#token-storage) for Linux Secret Service persistence versus keyutils fallback. On Android/Termux, [set up Termux:API](https://github.com/fitchmultz/pi-mcp-adapter/blob/main/OAUTH.md#android--termux) to save logins with Android Keystore. No MCP configuration changes are needed. Unauthenticated, header-token and stdio servers work without Keystore.

Large text results and app histories can include private data. Remove saved files when you no longer need them. If Pi can't save an app's history, retrieve pending messages before reloading or exiting.

## More docs

- [Configuration and installation options](https://github.com/fitchmultz/pi-mcp-adapter/blob/main/docs/reference.md#quick-start) · [All commands](https://github.com/fitchmultz/pi-mcp-adapter/blob/main/docs/reference.md#commands) · [OAuth guide](https://github.com/fitchmultz/pi-mcp-adapter/blob/main/OAUTH.md)
- [Development](https://github.com/fitchmultz/pi-mcp-adapter/blob/main/docs/development.md) · [Changelog](https://github.com/fitchmultz/pi-mcp-adapter/blob/main/CHANGELOG.md)
- [Watch the demo](https://github.com/user-attachments/assets/4b7c66ff-e27e-4639-b195-22c3db406a5a) · [Why tool size matters](https://mariozechner.at/posts/2025-11-02-what-if-you-dont-need-mcp/) · [MIT license](https://github.com/fitchmultz/pi-mcp-adapter/blob/main/LICENSE)
- **For AI agents:** see [AGENTS.md](https://github.com/fitchmultz/pi-mcp-adapter/blob/main/AGENTS.md) for the architecture map, invariants, and verification commands.
