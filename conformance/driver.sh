#!/usr/bin/env bash
# Per-scenario wrapper spawned by the conformance CLI. Each process gets an
# isolated OAuth store and callback port, then launches the TypeScript driver.
set -euo pipefail

cd "$(dirname "$0")/.."

export PI_MCP_ADAPTER_TEST_AUTH_STORE=memory

# Pre-registered browser clients require an exact callback port. Allocate one
# per process. The full runner is sequential, avoiding the race between probing
# a free port and binding it. Assign before exporting so an allocation failure
# stops this wrapper instead of silently selecting the default port.
MCP_OAUTH_CALLBACK_PORT="$(node conformance/callback-port.ts)"
export MCP_OAUTH_CALLBACK_PORT

node conformance/driver.ts "$@"
