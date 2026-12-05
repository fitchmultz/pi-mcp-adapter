# Quality exceptions

This record accompanies the [v5.8 adoption audit](quality-audit.md). Finding versions below record the original evidence. The audit identifies the toolchain used to recheck the active exceptions.

`quality-exceptions.json` binds each site-based exception to its file, native rule, named AST scope, child path, node kind, operation text and enclosing conditions. An `ExportNamedDeclaration` scope without `source` selects the exported function declaration with that name; with `source`, it selects the re-export from exactly that module that exports the named identifier. Function-signature sites compare the exact function header before its AST body. A changed selector requires review with the affected implementation. The inventory verifies scope, not the quality argument. `check:directives` checks attachment and rejects copied, replaced, duplicated and stale directives. Native Oxlint still checks every unaffected operation and reports unused directives.

## QX-032: Copy Pi's native context without reading its getters

- **Finding:** Oxlint 1.96.0 reports `typescript/no-unsafe-type-assertion` on the return in `host-contract.ts`. The standard `Object.defineProperties` declaration returns the type of its target (`{}` here); it does not infer added properties from the descriptor map.
- **Contract and comparison:** Pi's context carries live getters and non-enumerable tool methods. Using `{ ...ctx }` as the typed target passes lint, but it invokes the `executionCwd` getter on Fitch Pi `90761f1f4` and fails the native SDK test with two lookups. Copying the native descriptors directly does not call the getters or omit tool methods. The adapter replaces only the working-directory and trust values with the invocation snapshot.
- **Adjustment and protection:** One directive covers the exact descriptor copy. The other assertions in the file stay checked. The MCP-224 SDK test checks that reading the hook's working directory after a directory switch still uses the snapshot, and that the adapter issues only one lookup. Remove the assertion if the standard library can infer the descriptor-created type.

## QX-026: Validate URL bytes with the native constructor

- **Finding:** Oxlint 1.90.0 reports `eslint/no-new`, with no options, on the standalone `new URL(resolved)` in `utils.ts`'s `resolveServerUrl`. The installed rule's upstream implementation (`crates/oxc_linter/src/rules/eslint/no_new.rs`, tag `oxlint_v1.90.0`, lines 48–60) reports constructor expressions whose parent is an expression statement.
- **Contract:** URL resolution returns the original interpolated string, not its canonicalized serialization. Invalid inputs retain the constructor's native `TypeError` as the outer error's cause, including `ERR_INVALID_URL` and `input`. Node 24.22.2's `internal/url:895-905` invokes its native parser with exceptions enabled. The parser calls `ThrowInvalidURL`, which creates `ERR_INVALID_URL` and attaches the input (`src/node_url.cc:451-461,619-639`, tag `v24.22.2`). The installed `@types/node` 24.19.1 declares the constructor and the non-throwing `URL.canParse` and `URL.parse` alternatives at `url.d.ts:511-539`.
- **Comparison:** The straightforward compliant alternative is `if (!URL.canParse(resolved)) { throw new Error("Invalid URL"); }`, inside the existing catch-and-wrap boundary. `URL.parse(resolved) === null` has the same limitation: both discard the native failure and require manufacturing an error. A new `TypeError("Invalid URL")` still omits the native code and input. Returning `new URL(resolved).href` preserves constructor failure but changes valid bytes such as `https://EXAMPLE.test:443/a/../b?query=%2f`. Assigning an otherwise unused instance or reading an irrelevant property merely to silence lint adds dummy state; a forwarding constructor helper hides the same operation. The constructor-only validation is retained explicitly.
- **Adjustment:** One next-line directive for one rule, bound to the named function and exact expression statement in `quality-exceptions.json`. No global rule setting or AST selector support changes. No other constructor call or private helper arity is exempted.
- **Verification:** `__tests__/utils-url.test.ts` compares the real resolver's cause, subclass, code and input with the native constructor and checks unchanged valid bytes. The operation-bound directive suite runs native accepted, unsuppressed, unused and neighboring-constructor controls, and rejects copied, replaced same-count and duplicate directives. Run `npm run lint:resource-runtime`, `npm run lint:quality`, `npm run check:directives`, `npm run check:policy`, `npm run typecheck:all` and the URL and quality suites.
- **Remaining protection and review:** Automatic rejection of this one discarded constructor value is lost. Native URL validation, compiler checking, exact operation inventory and runtime error/byte assertions remain. The inventory binds syntax and attachment, not global declaration identity; review must keep `URL` bound to Node's native global rather than a local substitute. All neighboring constructors remain checked. Revisit when Node exposes the original failure through a non-throwing URL API or the resolver's error/byte contract or native lint rule changes. A separate critical pass accompanies the bounded adoption; hosted and latest-host acceptance remain integration-owned.

## QX-030: Preserve the standalone bridge's callback surface

- **Finding and scope:** Oxlint 1.90.0 with oxlint-tsgolint 7.0.2005 reports `unicorn/prefer-add-event-listener` for the native `AppBridge.onmessage` setter and `typescript/no-deprecated` for the two legacy notification setters and their identity reads. Only the five expressions in `probeBridge` in `__tests__/fixtures/app-bridge-bundle-probe.ts` are authorized by the operation inventory.
- **Contract:** The standalone-bundle test retains its original export, method and all eight callback assertions. The probe statically imports the installed Apps 2.0.4 declaration; a synchronous Node resolver hook loads the exact newly generated standalone bytes instead. No class predicate, structural imitation or unsafe module assertion replaces the native receiver. Apps declares `onmessage` as a `ui/message` request handler at `node_modules/@modelcontextprotocol/ext-apps/dist/src/app-bridge.d.ts:405-443`, distinct from the notification events. The initialized getter/setter remains declared at lines 404-405, and the sizechange getter/setter at lines 352-353.
- **Actual comparison:** Replacing the initialized or sizechange assignment with `addEventListener` preserves notification listening but fails the original callback identity assertion: each getter returns `undefined`. Replacing the message request setter with `addEventListener("message", ...)` rejects with `Unknown event: message`; the typed event map also excludes that event. These three alternatives were executed against the real committed standalone bundle. Event-only tests would silently drop the original compatibility assertions rather than adopt a safer implementation of them.
- **Adjustment and protection:** Five next-line directives retain these existing checks; new code is not encouraged to use deprecated notification setters. All other callback operations, deprecations, types and rules remain checked. The native neighbor controls in `__tests__/quality/directive-policy.test.ts` retain deprecation and event-listener findings, and the inventory rejects wrong-file, replaced and duplicated directives.
- **Evidence and review:** The adopting change retains the actual alternative programs, failing callback assertions, native diagnostics and passing original-bundle probe in its task evidence. Initial missing-environment attempts are recorded separately and are not qualification. Review is a distinct self-performed pass; integration and independent review remain coordinator-owned. Revisit when the shipped compatibility surface deliberately changes or native lint recognizes request setters and retained compatibility tests.

## QX-031: Keep native coercion in the raw echo fixture

- **Finding and scope:** Oxlint 1.90.0 with oxlint-tsgolint 7.0.2005, `typescript/no-base-to-string` (`checkUnknown: false`), reports the native `String(request.params.arguments?.value ?? "")` in the named `callTool` handler of `__tests__/fixtures/mcp-code-server.mjs`. Only its `echoText` declaration is authorized.
- **Contract:** This actual stdio server accepts arbitrary wire values and returns both their native JavaScript text representation and their untouched structured value. An object echoes as `[object Object]`; JSON serialization is a different output contract. The handler retains native dispatch, errors, cancellation, pending-call behavior and raw extensions.
- **Actual compliant comparison:** Replacing `String` with the suggested `JSON.stringify` was run through the real SDK transport and fails the original object-text contract, returning `{"value":1}`. A fully lint- and compiler-clean comparison instead decomposes coercion into nullish, primitive, array and object cases, recursively maps array elements, checks an own `toString` property, synthesizes the native TypeError, and returns the object tag. It executes successfully through the same native stdio call but replaces one native operation with a maintained reimplementation of JavaScript coercion. That is a material readability and maintenance cost, with no additional validation responsibility for this echo fixture. The exact comparison implementation and all intermediate failures are retained with the adopting change's evidence; no failing attempt is reported as compliant.

The compliant comparison replaces the native `String(value ?? "")` operation with this function. It passes native lint and the canonical compiler, and its object echo passes through the same SDK transport:

```js
/** @param {unknown} value @returns {string} */
function coerceEcho(value) {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value !== "object") {
    throw new TypeError("Non-JSON echo value");
  }
  if (Array.isArray(value)) {
    return value.map((item) => coerceEcho(item)).join(",");
  }
  if (Object.hasOwn(value, "toString")) {
    throw new TypeError("Cannot convert object to primitive value");
  }
  return "[object Object]";
}
```

- **Adjustment and protection:** One next-line directive preserves native coercion. This does not allow general object stringification, change accepted inputs, widen an annotation, or disable unchecked-value protections. The neighboring native control still rejects an unrelated object conversion. The directive inventory rejects copying, same-count replacement, duplication and stale directives. All other rules stay active.
- **Evidence and review:** Real SDK object echoes and the JSON alternative establish the byte difference. The fixture's actual consumers, the instruction discovery suites and `__tests__/runtime/lazy-import-cancellation.test.ts`, retain instructions and cancellation assertions. `__tests__/quality/directive-policy.test.ts` qualifies the accepted operation and neighboring finding. A distinct self-performed review checks the comparison and remaining detection; integration and independent review remain coordinator-owned. Revisit if the fixture's text contract or native rule changes.

## QX-7001: Keep the JSON Schema `then` keyword in the raw catalog descriptor

- **Finding and scope:** Oxlint 1.90.0 reports `unicorn/no-thenable`, which has no options, on the `then` key of the `allOf` conditional subschema in the top-level `descriptor` of `__tests__/catalog-metadata.test.ts`. The installed rule also reports a computed `["then"]` key and a `then` pair passed to `Object.fromEntries`. Only the one `then` property selected by the operation inventory is authorized.
- **Contract:** The descriptor is the complete raw MCP tool descriptor for the cache, live-metadata, pinned-selection and ranking cases. Their assertions compare cached, live and pinned results with this same object, so the case must keep every original keyword, including the JSON Schema 2020-12 `if`/`then` pair. MCP core 2.4.0 accepts arbitrary input-schema keywords through `inputSchema`'s `catchall(z.unknown())` (`node_modules/@modelcontextprotocol/core/dist/schemas-DscsoNZN.mjs:738-742`), and the generated cache validator accepts the same conditional entry. The `then` value is a schema object, not a function. Promise resolution adopts only a callable `then` (ECMA-262, Promise Resolve Functions, §27.2.1.3.2). On Node 24.22.2, `await`, `Promise.resolve` and an async return each yield this exact object, while a callable `then` control is adopted.
- **Comparison:** The compliant rewrite `anyOf: [{ not: { required: ["state"] } }, { required: ["limit"] }]` expresses the same constraint and passes native lint. It changes the original input, so the raw-descriptor cases would no longer carry the conditional keywords. A computed key or an `Object.fromEntries` pair is still reported. Moving the descriptor into JSON text or a separate data file only hides the same property from lint, and it needs separate parsing and typing for the tool contract. The retained descriptor keeps the original keyword with one next-line directive.
- **Adjustment and protection:** One next-line directive for one rule, bound to the `then` property under the `descriptor` declarator in `quality-exceptions.json`. Other `then` keys remain reported, including a second JSON Schema conditional and callable `then` members. A callable value at the authorized key changes the operation and is rejected. `__tests__/quality/directive-policy.test.ts` checks the accepted site, an unsuppressed neighboring conditional, copied, replaced, duplicated and stale directives, the native finding without the directive, and the native unused-directive report. A declaration-origin control does not apply to this syntactic rule.
- **Evidence and review:** The adopting change retains the native findings for the original, computed and `Object.fromEntries` forms, the clean compliant rewrite, the await and SDK/cache probes, and the catalog and quality suite results. A distinct self-performed review checks the comparison and remaining detection; integration and independent review remain coordinator-owned. Revisit when the descriptor's input contract or the native rule changes. QX-7001 is a new identifier outside the sequential range and does not reuse a reserved migration identifier.

## QX-001: Observe the native transport in place

- **Finding:** Oxlint 1.90.0, `eslint/no-param-reassign` with `props: true`, reports the `transport.send` assignment in `wrapTransportWithMcpTrace`. Only that assignment in `mcp-trace.ts` is authorized.
- **Contract:** MCP client 2.4.0 requires the base stdio transport's own prototype to contain `_dispose` before it can create a disposable sibling for version negotiation. Its `dist/public-CvV4ZHkX.mjs:2490-2505` documents and implements that test. The same package detects stdio through the `stderr` and `pid` accessors at `dist/public-CvV4ZHkX.mjs:2211-2218`. Protocol cancellation reads `hasPerRequestStream` in `dist/src-CeKsbNLO.mjs:6180`. Tracing must retain those contracts, the native send receiver, callbacks and the original send error.
- **Comparison:** A separate `Transport` decorator can own its methods and forward `start`, `send`, `close` and callback slots. It cannot preserve the exact native prototype contract. A clone or a generic decorator therefore changes negotiation even if it implements the public `Transport` interface. An alias of the parameter merely conceals the same mutation and is not an alternative. The retained implementation changes only the native callback member and forwards through the original bound send.
- **Adjustment:** One next-line directive, one rule, at the `transport.send` member selected by the inventory. The assignment remains explicit. Other mutations, including other transport members, remain checked.
- **Evidence:** `__tests__/runtime/server-manager-legacy-handshake.test.ts` owns the real stdio contract. With tracing enabled and disabled, it verifies two native processes, successful classic initialization, both processes' exit and actual trace bytes. `__tests__/runtime/mcp-trace.test.ts` drives both directions through linked SDK transports, including a throwing observer and a failed trace writer. Exception-scope and native-rule controls are in `__tests__/quality/directive-policy.test.ts`.
- **Remaining protection and review:** There is no file-wide or name-based allowance. Revisit when the SDK supports transport observation directly or changes its prototype and cancellation contracts. Qualification results are recorded with the adopting change.

### Delegating comparison

The comparison uses the same installed client and `__tests__/fixtures/legacy-no-discover-server.mjs` as the native stdio test. The server exits when it receives `server/discover`. `Client` selects `versionNegotiation: { mode: "auto" }`, with a 1,000 ms connect timeout.

The alternative forwards the public stdio operations and callback slots. Its `send` method has its own owner, so observation there does not require parameter reassignment:

```js
class DelegatingTransport {
  constructor(native) {
    this.native = native;
  }
  start() {
    return this.native.start();
  }
  send(message, options) {
    return this.native.send(message, options);
  }
  close() {
    return this.native.close();
  }
  get onmessage() {
    return this.native.onmessage;
  }
  set onmessage(handler) {
    this.native.onmessage = handler;
  }
  get onerror() {
    return this.native.onerror;
  }
  set onerror(handler) {
    this.native.onerror = handler;
  }
  get onclose() {
    return this.native.onclose;
  }
  set onclose(handler) {
    this.native.onclose = handler;
  }
  get stderr() {
    return this.native.stderr;
  }
  get pid() {
    return this.native.pid;
  }
  get sessionId() {
    return this.native.sessionId;
  }
}
```

The native transport reaches classic initialization and `tools/list`, using two child processes. This decorator is rejected with `the disposable sibling probe requires the SDK's base StdioClientTransport`, after one child process exits. Both runs verify that every child has exited. Adding tracing to the decorator does not change the prototype check that causes this failure.

## QX-007: Read initialized capabilities on native legacy stdio

- **Finding:** Oxlint 1.90.0 and oxlint-tsgolint 7.0.2005 report `typescript/no-deprecated` at the initialized capability getter in the named `reportClientCapabilities` functions in `__tests__/fixtures/oauth-cross-app-stdio.ts` and `__tests__/runtime/fixtures/elicitation-server.mjs`. There are no rule options. Both receivers are the native protocol owned by a current `McpServer`.
- **Contract:** Stdio defaults to legacy version negotiation in `McpServerManager.createClient` (`server-manager.ts:783`). Its client capabilities belong to `initialize`, not a per-request envelope. MCP server 2.4.0 documents that distinction in `dist/mcp-BCJHyo7l.d.mts:3066-3075`. Its accessor returns the actual initialized value in `dist/mcp-oHn3ureC.mjs:1211-1213`. The fixture uses the current `McpServer` API and native stdio transport. The fixtures must report the capabilities actually received. The OAuth parent verifies that stdio does not advertise enterprise authorization or resolve an IdP source. The elicitation parent verifies form support in both Pi modes, URL support only in TUI mode, and actual form and URL callback replies.
- **Comparison:** The recommended per-request context can validate modern capabilities without a deprecated call:

  ```ts
  const envelope = z.record(z.string(), z.unknown()).parse(context.mcpReq.envelope);
  const capabilities = ClientCapabilitiesSchema.parse(
    envelope["io.modelcontextprotocol/clientCapabilities"],
  );
  ```

  This callback passes the compiler and native lint. Through a real default stdio connection, the OAuth tool returns `isError: true` because the envelope is `undefined`. The elicitation fixture uses low-level protocol handlers to retain thrown JSON-RPC errors. Substituting the same validated per-request implementation there passes native lint and the root compiler, but both existing TUI/RPC capability cases reject with `Invalid input: expected record, received undefined`. Restoring the accessor passes all 24 handler and SDK cases. Returning empty capabilities instead would let the negative capability assertion pass without observing the initialized client. Intercepting initialization would replace or wrap the SDK's protocol handler instead of reading its public value.

- **Adjustment:** One next-line directive at each of the two inventoried native accessor calls, bound to the named function and exact initialized-capability declaration. Other deprecated SDK operations remain checked.
- **Evidence:** The parent cross-app suite runs the standalone fixture through `McpServerManager`, parses its actual tool response with `ClientCapabilitiesSchema`, checks absent enterprise extensions, and verifies that the command marker and IdP request history stay empty. The separate shutdown fixture checks the native cancelled call and uncaught-exception result in its own process. The elicitation SDK suite owns actual form replies, form-only versus URL capability advertisement, URL completion deduplication, and -32042 handling through proxy/direct tools, resources and UI resources. The directive-policy suite qualifies both native accessor shapes and requires adjacent unapproved `getClientVersion()` calls to fail with the native deprecation diagnostic and location.
- **Remaining protection and review:** The fixture asserts that initialized capabilities exist before serializing them. Compiler checks retain the native `McpServer` receiver, and all other safety and deprecation checks remain active. The operation inventory rejects copied, replaced, duplicated and stale directives. Revisit when stdio uses per-request envelopes or the SDK supplies a nondeprecated accessor for the supported initialize-based contract.

## QX-009: Forward a stored persistence failure

- **Finding:** Oxlint 1.91.0 and oxlint-tsgolint 7.0.2005 report `typescript/only-throw-error` for the stored `unknown` failure in `McpTraceWriter.flush`. The rule permits immediate catch-variable rethrows, not a recorded failure.
- **Contract:** Ordinary tracing isolates write failures from MCP calls; strict flush reports the same original failure. An Error's identity, subtype and cause and non-Error rejection values remain intact. The native SDK trace test covers Error, string and object failures while the tool call still succeeds.
- **Compliant alternative tried:** Replacing the throw with `return Promise.reject(this.persistenceError)` preserves runtime rejection values but fails native `typescript/prefer-promise-reject-errors` at the same operation. Although `allowThrowingUnknown: true` is required and enabled, the preceding `!== undefined` guard narrows the value, so the rule no longer accepts it as unknown. Reproduction: `npm run lint` on Oxlint 1.91.0 reports “Expected the Promise rejection reason to be an Error.” Re-annotating or aliasing the value only to defeat narrowing conceals the same operation. Wrapping it in Error changes identity and values. Reworking the writer's queue and failure representation solely for this throw adds lifecycle changes without a safety benefit.
- **Adjustment:** One next-line directive for `typescript/only-throw-error`, bound to `McpTraceWriter.flush`, the exact throw and its strict-flush condition. No Promise rejection or other throw rule is relaxed.
- **Eligibility:** Preserves supported failure identity and avoids an unnecessary queue-lifecycle rewrite. This is not migration debt or a count allowance.
- **Protection:** Operation-bound copied, replaced, duplicate, stale and native neighbor controls remain in `__tests__/quality/directive-policy.test.ts`. `__tests__/runtime/mcp-trace.test.ts` owns runtime isolation and exact rejection assertions. All other operations retain native checking. Revisit when the tools recognize this stored failure flow without type laundering.
- **Review:** Separate self-review of the actual implementation, failed compliant alternative and native tests; no independent tool-using reviewer was available locally.

## QX-010: Observe native MCP callbacks

- **Finding:** Oxlint 1.90.0 reports `unicorn/prefer-add-event-listener` at `connection.client.onerror` in the named `observesLateSseError` HTTP test callback. There are no rule options.
- **Contract:** The installed MCP client 2.4.0 inherits the public `Protocol.onerror?: (error: Error) => void` callback (`node_modules/@modelcontextprotocol/client/dist/index-BCNZS4Ap.d.mts:2099`). The protocol invokes that callback directly (`dist/src-CeKsbNLO.mjs:5890-5892`). It is not an `EventTarget`. The receiver comes from `McpServerManager.connect`, whose client is a native SDK subclass with the SDK's private members, not an unverified structural stand-in.
- **Comparison:** The prescribed `connection.client.addEventListener("error", handler)` cannot observe this SDK: the member does not exist. A real `new Client({ name: "callback-contract", version: "1" })` reports `addEventListener` absent and `onerror` present. Removing the callback observation would drop the existing assertion that a stream can fail after delivering its complete result without replaying the completed call. A separate event target would not receive the SDK's callback and would need the same assignment to bridge it.
- **Transport contract:** `retainsCancelledCallbackTail` in `__tests__/runtime/callback-http-lifetime.test.ts` observes the actual connected transport's `onmessage`, then forwards the message and extra information to the original callback. MCP client 2.4.0 declares this callback in `dist/index-BCNZS4Ap.d.mts:1762` and on `StreamableHTTPClientTransport` in `dist/index.d.mts:2410`. Neither interface has `addEventListener`. The HTTP test waits for a real `notifications/cancelled` dispatch before closing the transport. Removing that observation loses the distinction between a cancelled callback tail and an ordinary pending callback.
- **Manager scope:** Five production assignments are also enumerated: `ConnectionSetup.discover` installs native `Client.onclose`; `HttpConnection.observeChallenge` forwards the native transport's previous error callback before recording an active OAuth challenge; `ToolTransportObserver.attach` forwards native messages and errors while observing actual tool outcomes; `createStdioConnection` forwards native stdio closure and ends only that transport's pending send waits. `connection-callbacks.ts` constructs genuine `ManagedClient extends Client` receivers. HTTP, SSE, stdio and Unix-socket constructors supply the real transports; no callback stand-in is introduced. The SDK's `Transport` callback slots are declared in `dist/index-BCNZS4Ap.d.mts:1748-1762`, and `Protocol.onclose` in the same file at line 2093. The straightforward `addEventListener` replacement has no declaration or runtime method on these receivers. A bridging EventTarget still needs the same assignments and introduces a second event authority.
- **Adjustment:** One next-line directive at each of the seven inventoried native callback members. The transport sites are bound to their exact native callback assignments. No DOM, AbortSignal or unlisted callback site is allowed.
- **Manager evidence:** Native receiver and compiler comparisons are retained with the manager-adoption evidence. The directive-policy suite checks all actual manager source operations against native lint, removes each directive to require its original rule at its source line, and rejects copied, same-count replaced, duplicate, misplaced and unused controls. Real HTTP cancellation, session lifetime, reconnect and shutdown suites retain outcome and ordering assertions. Only the enumerated operations lose the EventTarget preference; type/argument, lifecycle, async and other lint checks remain active.
- **Evidence:** The error test delivers a complete result, sends a later UI notification, destroys the same SSE stream, and requires exactly one native error and one tool invocation. The cancellation test delivers sampling and elicitation callbacks and cancellation over real HTTP and SSE, verifies dispatch, and holds native close until the delayed handler completes. The directive-policy suite exercises both actual SDK receiver types, named-function-expression attachment and neighboring native event-listener violations.
- **Remaining protection and review:** Native lint still checks every other callback assignment. Compiler checks retain the actual SDK receiver and callback argument types. The inventory rejects changed, copied and duplicate operations; review establishes the receiver's provenance. Revisit if the SDK adds a native event-listener API or the rule recognizes the SDK contract.

## QX-012: Exercise mutation of the supplied configuration snapshot

- **Finding:** Oxlint 1.90.0 reports `eslint/no-param-reassign`, with `props: true`, at `config.mcpServers.docs.env.ORIGINAL` in the named `transformsSuppliedConfig` test callback.
- **Contract:** `createMcpAdapter` supplies `transformConfig` with a cloned configuration and clones its returned value. A host may mutate that supplied object and return shared host-owned settings without changing the caller's configuration or sharing subsequent runtime edits. The lifecycle test exercises that host callback through the native Pi SDK, checks registration before initialization, and verifies isolation across startup, reload and new-session contexts.
- **Comparison:** The straightforward compliant hook copies its input before changing it:

  ```ts
  const transformed = structuredClone(config);
  assert(transformed.mcpServers.docs?.env !== undefined);
  transformed.mcpServers.docs.env.ORIGINAL = "transformed";
  return { ...transformed, settings: sharedSettings };
  ```

  That hook protects itself from a missing adapter-side input clone. It cannot prove that another host can safely mutate the object the adapter supplies. Removing mutation or mutating a separate fixture has the same loss. Aliasing the parameter would conceal the operation instead of preserving the check.

- **Adjustment:** One next-line directive at the exact member assignment in the named callback. The preceding assertion establishes that the configured server and environment exist. No production mutation, other callback, or other configuration member is authorized.
- **Evidence:** The existing parameterized lifecycle test owns input and returned-value isolation. Removing only the input `cloneMcpConfig(runtimeConfig)` at the `transformConfig` call in `index.ts` makes `vitest run __tests__/index-lifecycle.test.ts -t 'snapshot=false'` fail. The second and third captured inputs incorrectly contain `ORIGINAL: "transformed"`. The return-value clone remains intact. With that same broken adapter, the compliant local-copy callback above passes the focused test, typecheck and native lint. It therefore loses the input-isolation regression. Restoring the production and test files restores their exact original bytes. The directive-policy suite qualifies the named callback against the canonical `McpConfig` type and verifies that an adjacent unapproved settings assignment still produces the native parameter-mutation diagnostic.
- **Remaining protection and review:** Compiler checks retain the canonical callback and configuration contracts. All other parameter writes retain native lint. The operation inventory rejects copied, replaced, duplicated and stale directives. Revisit if the hook's mutation/ownership contract changes or the native rule gains an equally precise declaration-qualified allowance.

## QX-013: Preserve the primary native keyring load failure

- **Finding:** Oxlint 1.90.0 reports `eslint/preserve-caught-error` at the nested fallback failure in `keyring-store.ts:loadKeyringEntryClass`. The rule has no configured options.
- **Contract:** The synchronous default loader runs before the absolute-path fallback. Its original error and cause chain retain the published loader's binding diagnostics. The fallback detail belongs in the combined message, while the primary loader error remains the cause. `mcp-auth.test.ts` enforces that identity through the real Node module loader. `credential-store-errors.ts:causeChainContains` traverses these native causes for operator diagnostics.
- **Comparison:** Changing the inner constructor to `{ cause: fallbackError }` and removing the unused outer catch binding removes the native preserve-caught-error finding. The root compiler passes. The unchanged `preserves loader failures and tries the Linux musl binding after gnu` case fails with `original loader error was not preserved in the cause chain`. Restoring the primary cause passes that case. The two separate native assertion findings belong to QX-018 and remain visible during this rule-specific comparison. An `AggregateError` retaining the primary cause still produces this rule's finding; changing the error class alone does not resolve it.
- **Adjustment:** One next-line directive on the combined error construction, bound to the named loader and exact throw statement in `quality-exceptions.json`.
- **Verification:** Run `PI_MCP_ADAPTER_TEST_AUTH_STORE=memory node --test --test-name-pattern='preserves loader failures' mcp-auth.test.ts`, `npm run lint:credential-runtime`, `npm run check:directives` and the directive-policy suite. Its accepted nested-catch case preserves the primary cause; an adjacent unapproved caught-error replacement must retain the native diagnostic. Copied, replaced and duplicate operations are rejected by the inventory checker.
- **Remaining protection and review:** Automatic enforcement of the most recently caught error as this one cause is lost. The primary error remains an actual cause, fallback detail remains in the message, the constructor type remains checked, and all other error-preservation sites remain linted. The real loader test enforces the chosen cause identity. Revisit when the loading strategy or native rule changes.

## QX-016: Retain original methods for receiver-preserving delay spies

- **Finding:** Oxlint 1.90.0 and oxlint-tsgolint 7.0.2005 report `typescript/unbound-method` at the captures of `McpOAuthProvider.prototype.tokens`, `McpOAuthProvider.prototype.saveTokens` and `Response.prototype.json`. The rule has no options. Only the three named variable initializers in `__tests__/runtime/callback-http-lifetime.test.ts` are authorized.
- **Contract:** The tests delay native token reads, token persistence and response-body reads at distinct shutdown boundaries. They then call the captured original with the real invocation's receiver and arguments. The provider forwarders use `apply(this, args)` inside spies with `this: McpOAuthProvider`. The body reader uses `call(this)` with `this: Response` and treats the parsed result as `unknown`. Provider identity, issuer binding and stored credentials must remain those of the active connection. A replacement response or separately constructed provider cannot exercise that contract.
- **Comparison:** A compliant spy can reset itself, invoke the original through the receiver, and reinstall its delay implementation:

  ```ts
  const tokens = vi.spyOn(McpOAuthProvider.prototype, "tokens");
  tokens.mockImplementation(async function readTokens(this: McpOAuthProvider, ...args) {
    if (!entered && f.methods.includes("notifications/initialized")) {
      entered = true;
      await gate.promise;
    }
    tokens.mockReset();
    const result = this.tokens(...args);
    tokens.mockImplementation(readTokens);
    return result;
  });
  ```

  The compared persistence spy uses `this.saveTokens(...args)` between the same reset and reinstall. The compared body spy captures `const body: Promise<unknown> = this.json()` between its reset and reinstall, then returns that promise. All three pass the compiler, native lint and the same 20 real HTTP tests. This alternative changes shared spy state on every forwarded call, clears its call history and re-enters the spy to reach the original. Capturing the original once leaves the spy state alone and makes the receiver-preserving call explicit. The exception avoids that extra mock lifecycle without replacing native work.

- **Adjustment:** One next-line directive at each inventoried original-method capture. No unbound invocation or other capture is allowed. Each original remains local to the test and is called only with the explicitly typed native receiver.
- **Evidence:** `vitest run __tests__/runtime/callback-http-lifetime.test.ts` passes all 20 cases. The disposable compliant comparison runs the same 20 cases with the substitutions above and also passes. Both variants pass root typecheck and native lint. The tests assert that close waits for delayed work, no call is replayed, and actual token persistence has the expected result. The directive-policy suite checks each native capture and requires adjacent unapproved captures to fail at their own source line. Copied, changed and duplicate variable-initializer sites are rejected.
- **Dependency qualification:** With Vitest 5.1.0, the selected implementation and the disposable reset-and-reinstall comparison each pass all 20 real HTTP cases, native lint and the root compiler. `@vitest/spy/dist/index.d.ts:198-204` and `dist/index.js:74-77` retain `getMockImplementation()` as the configured mock implementation, not the captured original. `dist/index.js:195-212` shows that `mockReset()` still clears call history before restoring the default implementation. The comparison's extra shared mock lifecycle remains.
- **Remaining protection and review:** Other method references retain the native rule. Compiler checks retain each original method's signature and each spy's receiver. Real HTTP and stored-token assertions verify forwarding. The inventory authorizes the capture, not arbitrary later calls, so review must retain the explicit receiver at every use. Revisit if Vitest exposes an original-method call API that preserves the receiver without resetting shared mock state, or the rule recognizes this local capture-and-call flow.

## QX-017: Preserve the supported MCP sampling bridge

- **Finding:** Oxlint 1.90.0 with oxlint-tsgolint 7.0.2005 reports `typescript/no-deprecated` for the SDK's `CreateMessageRequest`, `CreateMessageResult`, `ModelPreferences`, `SamplingMessage` and `SamplingMessageContentBlock` types. MCP client 2.4.0 marks these declarations deprecated under SEP-2577 in `dist/index-BCNZS4Ap.d.mts:600-646`. This is an intentional protocol deprecation, not a checker false positive.
- **Contract:** The same SDK declarations retain sampling in the specification for at least twelve months after protocol version 2026-07-28. The adapter already advertises and handles remote `sampling/createMessage` callbacks through the host's model registry, with model selection, request and response approval, cancellation and unsupported-feature errors. Removing this bridge changes supported MCP behavior. The MCP server does not own the host's configured provider credentials, model selection or approval UI.
- **Comparison:** The SDK recommends migrating the caller to direct provider APIs. That migration changes the external MCP server; it is not a replacement operation available to this adapter for an unchanged remote sampling callback. A disposable real HTTP comparison sends the same callback with and without the configured bridge. The configured native client returns the actual model-registry response. The client without the bridge returns JSON-RPC `-32601`. Disabling sampling therefore does not preserve the existing operation. Deriving the same types from the SDK's schemas is not a compliant alternative: `@modelcontextprotocol/core/dist/schemas-DBHuY3cl.d.mts:3923-3929` marks `CreateMessageRequestSchema` deprecated for the same reason. Reconstructing the shape through aliases, unions or removed annotations would hide the same deprecated feature instead of assessing it.
- **Adjustment:** The native `no-deprecated` rule remains an error. Its `allow` option permits only the five named types above, with declaration origin `@modelcontextprotocol/client`, in `sampling-handler.ts` and `__tests__/runtime/sampling-handler.test.ts`. There are no site directives or allowances for SDK methods, schemas, other symbols, other packages or other files. `check:policy` verifies the exact scope, names and package qualifier and requires this record.
- **Evidence:** The 13 model-selection, approval, conversion and unsupported-feature cases use a real isolated Pi `ModelRegistry`, with typed spies only for provider output and controlled model/auth availability. The disposable comparison uses `createCallbackHttpFixture`, a native `McpServerManager`, real HTTP/SSE delivery and that same registry. Both comparison cases pass. The existing callback-lifetime suite owns native sampling cancellation and drain. Native qualification controls in `__tests__/quality/policy.test.ts` exercise all five accepted types in both scopes, same-named wrong-origin types, an unlisted SDK deprecation, a copied use outside the two-file scope and policy expansion.
- **Remaining protection and review:** The allowance loses deprecation diagnostics for these five native types at any use within the two named files. It does not permit unchecked values or disable typing, async safety, complexity, framework or unrelated deprecation rules. Compiler checks retain the actual native request, response and registry contracts. Runtime tests retain the supported callback behavior. Review must reject unrelated uses of the permitted sampling types. Revisit when the supported sampling contract changes, a shared nondeprecated SDK replacement becomes available, or the dependency changes its declarations.

### HTTP compatibility comparison

The disposable comparison creates an isolated native Pi context, takes a real model from its registry, and spies on provider completion to return synthetic text. It uses the maintained callback HTTP fixture with `legacy: true` and `inbound: true`. The compared connection setup is:

```ts
if (configured) {
  manager.setSamplingConfig({
    autoApprove: true,
    modelRegistry: native.context.modelRegistry,
    getCurrentModel: () => model,
    getSignal,
  });
}
await manager.connect(fixture.name, fixture.definition);
const response = await fixture.callback("sampling/createMessage", samplingRequest).response;
```

With `configured: true`, the reply contains `result.content` equal to `{ type: "text", text: "Synthetic compatibility response" }`. With `configured: false`, the same wire callback returns `error.code: -32601`. No external provider API is called, and this comparison does not claim that migrating an external MCP server to direct provider APIs preserves the old callback contract.

<a id="qx-018-type-the-two-lazy-native-keyring-loads"></a>

## QX-018: Type the enumerated native keyring binary fallback loads

- **Finding:** Oxlint 1.94.0 with `tsrs` reports `typescript/no-unsafe-type-assertion` at the resolved `.node` binary `createRequire` fallback in `keyring-store.ts` (plus the standalone CommonJS helper described below). The rule has no configured options.
- **Scope and contract:** Only the resolved, enumerated `.node` platform binding fallbacks are covered. The primary `@napi-rs/keyring` load in `keyring-store.ts:loadKeyringEntryClass` now uses lazy dynamic `await import("@napi-rs/keyring")` and requires no assertion or directive, using the native async `AsyncEntry` API (`index.d.ts:4-96`, `index.js:701-705`) so OS credential IPC does not block Node's event loop. Node's ESM loader cannot directly `import()` `.node` native addons (`ERR_UNKNOWN_FILE_EXTENSION`), so `loadKeyringNativeBindingFallback` still loads the resolved `.node` binary through `createRequire`, typed as `KeyringModule = Pick<typeof keyring, "AsyncEntry">`.
- **Type flow and assumptions:** Node's `require` result has type `any`. Each assertion supplies only the known platform binary's published type; no external credential payload is cast, and no predicate claims to validate constructor signatures. Production calls use the module's own `createRequire`, not an injected general loader. The fallback's path comes from the fixed native target mapping and `require.resolve`. This decision relies on the installed native platform binary honoring `@napi-rs/keyring`'s published declarations, as ordinary statically imported dependencies do. It does not establish safety for arbitrary substituted module exports.
- **Comparison:** The [complete cast-free adapter](quality-comparisons/keyring-entry.md) passes native lint and the root compiler, performs actual native credential round trips and rejects an invalid constructor and invalid password result. It introduces an opaque native handle, a facade class and reflective dispatch with result checks on every operation. The selected assertions preserve native instances and ordinary typed method calls without reimplementing the published API's runtime contract. The comparison records the concrete code and verification; this decision is not based only on brevity.
- **Adjustment:** Two next-line directives, each inventoried by its named function, exact operation and rule: one for `keyring-store.ts:loadKeyringNativeBindingFallback` (`.node` `AsyncEntry` fallback) and one for `mcp-keyring-helper.cjs:loadKeyringEntryClass` (standalone CommonJS `.node` `Entry` fallback). There is no file-wide or module-wide allowance.
- **Verification:** A direct macOS arm64 probe writes through the published package constructor, reads and removes through the independently resolved native binary, and verifies absence through the package constructor. The cast-free alternative passes both entrypoints and rejects malformed controls. `mcp-auth.test.ts` exercises the primary `import("@napi-rs/keyring")` failure fallback to `loadKeyringNativeBindingFallback` and observes event-loop progress during `AsyncEntry.getPassword()`. The directive-policy suite qualifies each accepted load and an adjacent unknown-to-module assertion that must still fail native lint. A wrong package/binary operation, copied directive and duplicate directive fail inventory verification. Run `npm run lint:credential-runtime`, `npm run check:directives`, `npm run typecheck` and the directive-policy suite.
- **Remaining protection and review:** These two native binary assertions receive no automatic runtime shape validation. Exact operation identity, native declaration imports, pinned dependency/lockfile cohorts, platform and fallback tests, and real native round trips constrain the assumption. All other unsafe assertions remain checked. The fallback target mapping is reviewed implementation, not a generic loader or a claim that the inventory proves dependency correctness. No physical Windows, FreeBSD or Linux credential store was exercised by the local macOS probe. Revisit when keyring's version, exports, binding contract or Node's `.node` dynamic-import support changes.

### Standalone recovery helper

`mcp-keyring-helper.cjs` runs as CommonJS in a fresh Linux keyring session. Its ordinary literal `require("@napi-rs/keyring")` receives declaration inference without an assertion or directive. Only the fallback's resolved `.node` require needs QX-018. Oxlint 1.90.0 with oxlint-tsgolint 7.0.2005 reports the native `typescript/no-unsafe-type-assertion` diagnostic. Its installed schema declares no rule options. The assertion supplies `Pick<typeof import("@napi-rs/keyring"), "Entry">` directly at the require call, not at an upstream unknown variable. The inventory selects the asserted require call within the ReturnStatement's `.Entry` receiver. It binds the loader, resolved package directory and binary suffix. The directive sits immediately above that call because the native diagnostic attaches there, not to the outer return.

The value comes from `createRequire(__filename)`, `require.resolve` and the helper's existing enumerated Linux suffixes. Keyring 2.1.2's `index.d.ts:96-196` declares the constructor, string-or-null read, void write and boolean delete. Its `index.js:318-334` loads the arm64 GNU binding; `index.js:701-705` exports the native binding and Entry directly. No credential payload is asserted. JSON request fields are validated before construction, and write payload validation retains its original position after construction. The receiver stays the actual native Entry.

The complete compliant adapter in the comparison above also applies to this standalone boundary. A checked CommonJS version uses a private unknown handle, `Reflect.construct`, receiver-preserving `Reflect.apply` and validation of all three method results. Both implementations pass the canonical compiler and production native lint. The adapter adds 67 source lines and a facade to the imported 147-line helper, changes its internal return contract to a three-method interface and adds adapter-specific errors. A function-only guard would not establish construction or method-result types. The chosen assertion instead trusts the installed binary's published declaration, under the same dependency assumption as the package's direct export. There is no measured performance claim.

Matched baseline, selected and compliant helper processes passed ordinary-load and forced-Linux-suffix protocol probes on Node 24.22.2 with the real macOS arm64 native binary. The checks cover newline-terminated JSON, status and stderr, invalid input, malformed JSON, the existing 1,048,576 UTF-16-code-unit input limit, Unicode write/readback, removal and absent readback. Each native round trip uses a newly generated isolated credential and independently verifies its removal. Forced suffix selection exercises the helper algorithm with a genuine native receiver, not Linux storage semantics. No real Linux or Android hardware is qualified by this comparison.

The existing directive-policy owner reads the actual helper and inventory. Its controls qualify native accepted attachment, require the unsafe-assertion diagnostic for an adjacent unknown value, require native unused-directive rejection, and reject wrong-file, wrong-function, changed-module with unchanged directive count, duplicate and stale directives. All unaffected unsafe checks remain enabled. Automatic runtime shape validation at this one native load is lost. The binary origin, published declaration, locked dependency cohort, native protocol and operation inventory constrain that trust; the inventory does not prove arbitrary substituted bindings safe. Revisit on native package, loader, declaration, suffix mapping or rule changes.

## QX-022: Preserve the published positional filtering API

- **Finding:** Oxlint 1.90.0 reports `eslint/max-params` on `tool-names.ts:isToolAllowed`. The production maximum is four parameters; the function has five. The installed `configuration_schema.json:13153-13194` exposes the maximum and `this` counting options, not a public-API allowance. The unsuppressed native invocation exits 1 with this diagnostic at the function name.
- **Scope and contract:** `public-types.ts` exports `types.ts`, which exports `tool-names.ts`. The package's `/types` export therefore exposes `isToolAllowed(toolName, serverName, prefix, includeTools?, excludeTools?)`. `search-ranking.ts`, `resource-tools.ts`, `tool-metadata.ts` and `ui-server.ts` pass both positional filters. The fifth argument must continue to exclude matching tools. No claim is made that an external consumer relies on `Function.length`, but this change also preserves its value of five.
- **Comparison:** The straightforward compliant alternative groups the filters:

  ```ts
  export function optionsAlternative(
    toolName: string,
    serverName: string,
    prefix: ToolPrefix,
    filters?: { includeTools?: unknown; excludeTools?: unknown },
  ): boolean {
    return (
      isToolIncluded(toolName, serverName, prefix, filters?.includeTools) &&
      !isToolExcluded(toolName, serverName, prefix, filters?.excludeTools)
    );
  }
  ```

  This implementation has four parameters and uses the same filtering owners. The canonical compiler accepts the current public call and the alternative's object call, but reports TS2554 for an unchanged five-position call to the alternative. An actual JavaScript call with the old positions also changes behavior: `("write", "docs", "server", ["write"], ["write"])` returns false now and true with the options implementation. Migrating internal callers alone does not preserve the exported package contract. A rest tuple preserves TypeScript call syntax but hides the same five conceptual parameters and changes native arity. It is not the chosen alternative.

- **Adjustment:** One next-line directive for `eslint/max-params` on the exported `isToolAllowed` declaration. `quality-exceptions.json` inventories only this complete declaration, including its exact signature and filtering body. The existing AST checker selects its `ExportNamedDeclaration`, so the directive attaches before `export` without widening the allowed comment-to-operation gap. No other function or signature is authorized.
- **Verification:** `npm run lint:config-runtime`, `npm run check:directives`, `npm run lint:quality`, `npm run typecheck`, `npm run typecheck:all`, the focused config and filtering suites, and `vitest run __tests__/quality/directive-policy.test.ts` qualify the selected implementation. The policy suite checks native accepted and unsuppressed cases, an unapproved five-parameter neighbor, native unused-disable detection, wrong file, wrong function, same-count signature replacement, wrong rule, wrong decision, duplication and a missing directive. The packed consumer verifies the public entrypoints; the adoption evidence additionally executes the packed predicate with all five positions and compiles valid and invalid positional consumers.
- **Remaining protection and review:** The parameter-count diagnostic is lost only for this inventoried declaration. Other structural and safety rules remain active, as does `max-params` on every neighbor. The compiler checks the public signature, and runtime tests retain include/exclude outcomes. The AST inventory establishes operation identity, not API compatibility by itself. Revisit on a public API change, a native rule change, or a supported migration that can preserve existing positional consumers without hiding arity.

## QX-025: Implement Pi's five-position tool callbacks

- **Finding:** Oxlint 1.90.0 reports `eslint/max-params` with the production `max: 4` on two native Pi tool callbacks: "too many parameters (5). Maximum allowed is 4." The native rule counts every position, including the update slot that these callbacks do not read.
- **Scope:** `quality-exceptions.json` enumerates exactly two named function expressions. No callback-name, file, origin or rule allowance is added.
  - `direct-tools.ts`: the `execute` callback returned by `createDirectToolExecutor`. Its selector binds the exact signature, ending at the function body's start, so body maintenance does not require copying the implementation into policy data.
  - `host-tools.ts`: `executeMcpGateway`. Its selector binds the complete callback expression, including its body, so the inventory does not authorize a different host callback body or a moved directive.
- **Contract:** Installed Pi 1.7.0 declares `ToolDefinition.execute(toolCallId, params, signal, onUpdate, ctx)` in `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:539`. Each callback is contextually typed by an alias that indexes that declaration. `DirectToolExecute` uses `ToolDefinition<TUnsafe<Record<string, unknown>>, Record<string, unknown>>["execute"]`, matching the TypeBox schema in `tool-loader.ts`. `HostToolExecute` in `host-contract.ts` uses each host tool's actual TypeBox parameter type, and `HostToolArguments` derives the gateway tuple through `Parameters`. No SDK callback or context type is copied. The fifth native context carries the caller's current session, model registry and signal for adapter hooks. Each callback forwards it to the configured `beforeExecute` hook: the direct executor with its dispatch signal, and the gateway through `executeGateway`. Native contexts come from Pi's runner, including its required tool-execution capabilities. The original adapter has the same five host callback positions.
- **Comparison:** Each alternative was compiled or run against the installed declaration:
  - The request-object alternative `async function execute(request: { toolCallId: string; params: Record<string, unknown>; signal: AbortSignal | undefined; ctx: Parameters<DirectToolExecute>[4] })` fails assignment to the native callback with TS2322 because Pi supplies a string first. The equivalent `HostToolExecute` assignment fails the same way. Internal `executeCall`, `executeSearch`, `executeConnect` and `runToolCall` already use cohesive request objects and need no exception. These helpers are not package exports.
  - Omitting the unused fourth slot makes that slot the update callback. Reading `ctx.cwd` there fails with TS18048 and TS2339 for both aliases, so the actual fifth context is lost.
  - The imported host candidate used a rest tuple: `execute: (...args: HostToolArguments<GatewayArguments>) => executeGateway(this.pi, this.host, this.options, args)`. That form passes native lint and the compiler, and its focused host suites passed except an unrelated missing-theme case. It is not a runtime defect. It keeps the same five imposed positions but hides them behind one rest parameter solely to satisfy the limit. The retained callbacks name the native positions explicitly. The gateway dispatcher still receives the SDK-derived tuple as one coherent value, with no extra callback wrapper or copied signature. No rest form of the direct callback was run separately; it is the same transformation of the same declaration.
- **Adjustment:** One `eslint/max-params` next-line directive per enumerated callback. Every other function, including each internal host and proxy helper, retains the production maximum of four.
- **Verification:** `__tests__/quality/directive-policy.test.ts` qualifies the direct callback's native acceptance and rejects a neighboring five-parameter function, a copied file, a same-count replaced signature, a wrong function, a moved directive with the same count, a duplicate callback, a missing directive and a native unused directive. It also qualifies an actual `HostToolExecute` callback, keeps the native diagnostic on an unapproved local five-parameter neighbor, and rejects a copied site, a changed callback, a duplicated directive and a stale site. Compiler comparisons verify both aliases' native assignment and reject the request-object and four-position alternatives. The focused direct-tool suites retain real SDK calls, native request options, cancellation and hook context forwarding. Native host lifecycle tests invoke the registered tools with real Pi tool contexts, and the real cached-startup child loads the source extension and performs the first stdio call. Existing hook, cancellation, caller-context and native SDK HTTP cases remain active. Run `npm run lint:proxy-runtime`, `npm run lint:host-runtime`, `npm run lint:quality`, `npm run check:directives`, `npm run check:policy`, `npm run typecheck:all` and the focused suites.
- **Remaining protection and review:** Parameter-count detection is lost only on these two inventoried callbacks. Native typechecking, every other structural, typing, asynchronous and assertion rule, and every other parameter limit remain active. The inventory establishes operation identity, not SDK correctness. Compiler assignment and native execution establish the SDK relationship; structurally compatible callback types alone do not prove declaration origin, so review also checks the canonical aliases and native registration sites. Revisit when Pi changes callback positions or context requirements, or when the linter's callback handling changes. For the direct callback, a finisher from the authoring model family made a separate critical pass. An independent reviewer from a different model family then rechecked the native declaration, compiler comparison, unsuppressed diagnostic and controls on the integrated change, and made its own critical pass. For the host callbacks, the independent host-adoption session reviewed the native relationship and made a separate final self-review. A different-family host delivery review then confirmed the positions and the rest-tuple alternative. A consolidation pass from a different model family than the author reran the unsuppressed diagnostics and compiler comparisons for all four callbacks. It merged the host callbacks into this decision without changing an operation, selector or directive reason.

## QX-024: Retain supported native SDK operations

- **Finding:** Oxlint 1.90.0 with oxlint-tsgolint 7.0.2005 reports `typescript/no-deprecated`, with no configured allowance, at four operations: the native SSE constructor export in `connection-runtime.ts`, its fallback construction in `HttpConnection`, the `super.setLoggingLevel` call in `ManagedClient`, and the `OAuthClientProvider.saveAuthorizationServerUrl` property in `ownOAuthProvider`.
- **Contracts:** MCP client 2.4.0 declares SSE compatibility in `dist/index.d.mts:2117-2119`, logging's functional deprecation window in `dist/client-BTIWJvaF.d.mts:795-801`, and issuer forwarding in `dist/index.d.mts:614-621`. Native `auth` still invokes `saveAuthorizationServerUrl(issuer)` before issuer checks (`dist/public-CvV4ZHkX.mjs:713`). `McpOAuthProvider.saveAuthorizationServerUrl` stores that issuer for cross-app token requests. `ManagedClient` owns the complete native logging request with the SDK's actual signature and private brand. SSE is constructed only after a genuine unsupported HTTP handshake; Streamable HTTP remains the default.
- **Comparison:** Dropping SSE rejects supported legacy servers; the installed SDK explicitly says both transports may be necessary. Importing the same deprecated constructor elsewhere, aliasing it or reflecting over it is not a replacement. Migrating a remote server to stderr/OpenTelemetry cannot preserve the client's `logging/setLevel` wire request. Omitting the logging override and issuer forwarding passes native lint and the compiler. In the comparison's real stdio exchange, the accepted logging request has no registered operation and the manager reports idle before receiving the reply; the selected override keeps it owned until that reply. Without issuer forwarding, the existing cross-app suite rejects actual exchanges with `OAuth crossAppAccess requires discovered MCP authorization server and protected resource metadata`. Moving issuer ownership into a new token wrapper would duplicate native auth/provider lifecycle. The selected code keeps the actual installed operations rather than recreating their implementation.
- **Adjustment:** Four next-line directives, each selected by exact AST operation and native source. The export selector additionally binds `@modelcontextprotocol/client` and the exported name; other deprecated imports, exports, calls and properties remain checked. `tsrs@7.1.0-beta.tsrs8` reports both the SDK property and its forwarding call. The forwarding property names its single required issuer argument so one directive covers both findings on the one inventoried line. The exception preserves supported transport behavior and native operation ownership.
- **Verification:** Actual-source directive controls require accepted native lint and each original unguarded diagnostic at its source line. Same-count replacements, copies, duplicates, misplaced/unused comments and a different export origin fail. The existing HTTP/SSE SDK, callback-lifetime, session and cross-app suites own real transport/callback/no-replay outcomes. Real HTTP and stdio logging exchanges, the compliant-omission comparison, cross-app failures and native receiver/compiler comparisons are retained with the adopting review.
- **Remaining protection and review:** Only these four supported operations lose deprecation findings. Native declarations still own signatures, private brands, arguments and results; the operation registry retains cancellation/drain ownership. Every neighboring deprecation remains checked. Revisit on SDK removal, a nondeprecated equivalent preserving the same wire/issuer behavior, or a change to supported legacy transports.
