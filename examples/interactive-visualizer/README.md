# Interactive Visualizer Example

A minimal MCP server example for `@fitchmultz/pi-mcp-adapter` that demonstrates:

1. **Charts (`show_chart`)**: Renders `bar`, `line`, `pie`, `doughnut`, `scatter`, `bubble`, `radar`, and `polarArea` charts via Chart.js
2. **Interactive SVG streaming (`stream_adventure`)**: Streams a choose-your-own-adventure decision tree tier by tier with clickable and keyboard-accessible choice nodes
3. **Bidirectional communication**: Send messages or clicked SVG choices from the UI back to the agent
4. **Streaming**: Datasets and SVG tiers arrive progressively while the view builds live

## Install locally

Use the adapter's [Node.js requirements](../../docs/reference.md#requirements), including enabled native SQLite for config-write locking.

```bash
cd examples/interactive-visualizer
npm install
npm run install-local
```

`npm run install-local` builds the server and UI bundle automatically and updates the `interactive-visualizer` entry in `<Pi agent dir>/fitch-mcp-adapter/mcp.json` (`~/.pi/agent/fitch-mcp-adapter/mcp.json` by default, honoring `PI_CODING_AGENT_DIR`). Its persistent `mcp.json.lock.sqlite` sidecar coordinates changes with other adapter writers. A busy writer exits without changing the config; retry after the other writer finishes. Restart Pi; `show_chart` and `stream_adventure` will be available through `tool_search`, `codemode`, and `mcp`.

## Usage

Ask the agent to show a chart:

> Show me a bar chart of quarterly revenue: Q1 $180k, Q2 $220k, Q3 $265k, Q4 $305k

The agent calls `show_chart`, the UI opens in Glimpse (macOS) or the browser, and the chart renders. Type a message in the input field and click "Send" to communicate back to the agent.

Or ask the agent to start an interactive adventure tree:

> Run the stream_adventure interactive decision tree

The agent calls `stream_adventure`, the SVG tree streams into the UI, and clicking or activating any choice node sends your decision back to the agent.

## Uninstall

```bash
npm run uninstall-local
```
