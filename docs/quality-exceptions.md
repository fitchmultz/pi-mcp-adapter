# Quality exceptions

`quality-exceptions.json` binds each inline `oxlint-disable-next-line` directive to its exact file, rule, AST scope, and operation (`scripts/check-directives.mjs`), while `scripts/check-policy.mjs` verifies the scoped `QX-017` rule configuration.

## QX-032: Copy Pi's native context without reading its getters

`Object.defineProperties({}, Object.getOwnPropertyDescriptors(ctx))` in `host-contract.ts` preserves non-enumerable methods without invoking `executionCwd` getters prematurely, and TypeScript's `defineProperties` signature returns `{}` without a narrowing cast.

## QX-026: Validate URL bytes with the native constructor

`new URL(resolved)` in `utils.ts:resolveServerUrl` preserves Node's native `TypeError` (`ERR_INVALID_URL` and `input`) as `cause` while returning `resolved` unchanged without `href` canonicalization; `URL.canParse` / `URL.parse` discard the native error object.

## QX-030: Preserve the standalone bridge's callback surface

`__tests__/fixtures/app-bridge-bundle-probe.ts` exercises `AppBridge.onmessage` (a request setter, not an `EventTarget` event) and legacy `oninitialized` / `onsizechange` getter/setter identity on the generated standalone bundle.

## QX-031: Keep native coercion in the raw echo fixture

`String(request.params.arguments?.value ?? "")` in `__tests__/fixtures/mcp-code-server.mjs` intentionally returns JavaScript's native string coercion alongside raw `structuredContent` in the test echo fixture.

## QX-7001: Keep the JSON Schema `then` keyword in the raw catalog descriptor

`__tests__/catalog-metadata.test.ts` tests round-tripping of a JSON Schema 2020-12 `if`/`then` object literal (not a callable Promise thenable), which `unicorn/no-thenable` flags unconditionally.

## QX-001: Observe the native transport in place

`wrapTransportWithMcpTrace` in `mcp-trace.ts` wraps `transport.send` on the concrete SDK `StdioClientTransport` instance because `@modelcontextprotocol/client@2.4.0` checks `StdioClientTransport.prototype` directly during disposable-sibling version negotiation.

## QX-007: Read initialized capabilities on native legacy stdio

`__tests__/fixtures/oauth-cross-app-stdio.ts` and `__tests__/runtime/fixtures/elicitation-server.mjs` read `getClientCapabilities()` on legacy `initialize`-negotiated stdio connections where per-request capability envelopes are `undefined`.

## QX-009: Forward a stored persistence failure

`McpTraceWriter.flush` in `mcp-trace.ts` rethrows `this.persistenceError` verbatim in strict mode so `Error` subtypes, causes, and non-`Error` rejection values survive without wrapping.

## QX-010: Observe native MCP callbacks

MCP SDK `Client` / `Protocol` and `Transport` expose `onerror`, `onclose`, and `onmessage` callback slots rather than `EventTarget.addEventListener` in `connection-*.ts`, `tool-transport.ts`, and transport lifetime tests.

## QX-012: Exercise mutation of the supplied configuration snapshot

`__tests__/index-lifecycle.test.ts` mutates the `config` argument passed into `transformConfig` to prove `createMcpAdapter` supplies an isolated clone to host hooks.

## QX-013: Preserve the primary native keyring load failure

`loadKeyringEntryClass` in `keyring-store.ts` attaches the primary package loader failure as `{ cause: loaderError }` when the secondary `.node` binary fallback also fails so operator diagnostics retain the primary cause chain.

## QX-016: Retain original methods for receiver-preserving delay spies

`__tests__/runtime/callback-http-lifetime.test.ts` captures `McpOAuthProvider.prototype.tokens`, `saveTokens`, and `Response.prototype.json` once and invokes them via `.apply(this, args)` / `.call(this)` inside delay spies without resetting Vitest spy call history.

## QX-017: Preserve the supported MCP sampling bridge

`.oxlintrc.json` allows the five SEP-2577-deprecated sampling types (`CreateMessageRequest`, `CreateMessageResult`, `ModelPreferences`, `SamplingMessage`, `SamplingMessageContentBlock`) from `@modelcontextprotocol/client` only in `sampling-handler.ts` and `__tests__/runtime/sampling-handler.test.ts` while the 12-month protocol window remains supported.

## QX-018: Type the enumerated native keyring binary fallback loads

Node's ESM loader cannot `import()` `.node` addons directly, so `keyring-store.ts:loadKeyringNativeBindingFallback` and `mcp-keyring-helper.cjs:loadKeyringEntryClass` type `createRequire` loads of resolved `@napi-rs/keyring` platform binaries against its published declarations.

## QX-022: Preserve the published positional filtering API

`isToolAllowed(toolName, serverName, prefix, includeTools?, excludeTools?)` in `tool-names.ts` is part of the published `/types` API surface and retains its 5-parameter positional signature above production `max-params: 4`.

## QX-025: Implement Pi's five-position tool callbacks

`createDirectToolExecutor` (`direct-tools.ts`) and `executeMcpGateway` (`host-tools.ts`) implement Pi's 5-parameter `ToolDefinition.execute(toolCallId, params, signal, onUpdate, ctx)` signature directly so `ctx` reaches `beforeExecute` without rest-tuple indirection.

## QX-024: Retain supported native SDK operations

`connection-runtime.ts`, `connection-http.ts`, `connection-callbacks.ts`, and `connection-oauth-ownership.ts` retain four supported `@modelcontextprotocol/client@2.4.0` compatibility hooks: legacy `SSEClientTransport` fallback after HTTP 404/405/406/415, `ManagedClient.setLoggingLevel` operation tracking, and `saveAuthorizationServerUrl` issuer forwarding for cross-app OAuth.
