# Quality exceptions

[`quality-exceptions.json`](../quality-exceptions.json) binds nine inline `oxlint-disable-next-line` directives to their exact files, rules, AST scopes, and operations. `scripts/check-directives.mjs` verifies those sites, and `scripts/check-policy.mjs` verifies the scoped `QX-017` rule configuration. Standing baseline waivers live in [`.fitchhub/standards-record.json`](../.fitchhub/standards-record.json).

## QX-032: Copy Pi's native context without reading its getters

`defineContextProperties` in `host-contract.ts` copies the native context's own descriptors and applies overrides without reading guarded getters or dropping non-enumerable methods. TypeScript's `Object.defineProperties` return type describes only the empty target, so the helper asserts the preserved context type once.

## QX-7001: Keep the JSON Schema `then` keyword in the raw catalog descriptor

`__tests__/catalog-metadata.test.ts` tests round-tripping of a JSON Schema 2020-12 `if`/`then` object literal (not a callable Promise thenable), which `unicorn/no-thenable` flags unconditionally.

## QX-007: Read initialized capabilities on native legacy stdio

`__tests__/fixtures/oauth-cross-app-stdio.ts` and `__tests__/runtime/fixtures/elicitation-server.mjs` read `getClientCapabilities()` on legacy `initialize`-negotiated stdio connections where per-request capability envelopes are `undefined`.

## QX-016: Retain the original token reader for a receiver-preserving delay spy

`__tests__/runtime/callback-http-lifetime.test.ts` captures `McpOAuthProvider.prototype.tokens` and forwards it with the active provider as the receiver. The spy stays installed across token reads so it can delay the specific read triggered by the initialized notification.

## QX-017: Preserve the supported MCP sampling bridge

`.oxlintrc.json` allows the five SEP-2577-deprecated sampling types (`CreateMessageRequest`, `CreateMessageResult`, `ModelPreferences`, `SamplingMessage`, `SamplingMessageContentBlock`) from `@modelcontextprotocol/client` only in `sampling-handler.ts` and `__tests__/runtime/sampling-handler.test.ts` while the 12-month protocol window remains supported.

## QX-024: Retain supported native SDK operations

`connection-runtime.ts`, `connection-http.ts`, and `connection-oauth-ownership.ts` retain supported `@modelcontextprotocol/client` compatibility hooks: legacy `SSEClientTransport` fallback after HTTP 404/405/406/415, `ManagedClient.setLoggingLevel` operation tracking, and `saveAuthorizationServerUrl` issuer forwarding for cross-app OAuth.
