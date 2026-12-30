import {
  allow,
  arr,
  BACKGROUND_CONTEXT,
  checkValue,
  constant,
  type Context,
  type defineFacet,
  deny,
  forbidden,
  int,
  invalid,
  keyed,
  map,
  method,
  obj,
  type Reference,
  reportError,
  type Static,
  str,
  uuidv7,
} from "@earendil-works/pi-roam/v1";
import {
  type Applied,
  callerOfPrincipal,
  checkLocks,
  givesTo,
  policySnapshot,
  thingServer,
} from "@earendil-works/pi-roam/v1/server";
import { Secrets, valueUnavailable, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { mcpAdapterPlugin } from "./plugin.ts";
import {
  AdapterSettingsSnapshot,
  ConfigureResult,
  DEFAULT_SETTINGS_VALUES,
  DecryptedServerSecrets,
  getOwnRecordValue,
  hasRequiredServerSecrets,
  IDLE_TIMEOUT_RANGE,
  LEGACY_SERVER_REVISION,
  McpAdapterServerSecrets,
  McpAdapterSettingsId,
  McpAdapterSettingsKind,
  PublicMcpServer,
  RemoveServerInput,
  REQUEST_TIMEOUT_RANGE,
  serverNeedsActiveSecrets,
  serverUsesBearerToken,
  setOwnRecordValue,
  SETTING_FIELD_NAMES,
  settingFields,
  SettingsPatch,
  SettingsValues,
  type UpsertMcpServer,
  UpsertServerInput,
} from "./settings-contract.ts";
import {
  assertServerTargetName,
  buildPublicServer,
  clonePublicServers,
  decodeSecretPayload,
  hasAnySecret,
  hasSecretMutation,
  InvalidSecretPayloadError,
  mergeHttpSecrets,
  mergeStdioSecrets,
  metadataOfPayload,
  metadataOfServer,
  preservesAnyExistingSecret,
  type SecretMetadata,
  validateServerName,
} from "./settings-server-validation.ts";

type RoamServerHost = Parameters<Parameters<typeof defineFacet>[0]>[0];

const StoredConfiguration = obj({
  value: SettingsValues,
  servers: map(PublicMcpServer),
  secretsRevision: str(),
  revision: int({ min: 0 }),
});

function isStoredConfiguration(value: unknown): value is Static<typeof StoredConfiguration> {
  return checkValue(StoredConfiguration, value) === undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function capLegacyTimeouts(value: Record<string, unknown>): Record<string, unknown> {
  const { idleTimeout, requestTimeoutMs } = value;
  return {
    ...value,
    ...(typeof idleTimeout === "number" && idleTimeout > IDLE_TIMEOUT_RANGE.max
      ? { idleTimeout: IDLE_TIMEOUT_RANGE.max }
      : {}),
    ...(typeof requestTimeoutMs === "number" && requestTimeoutMs > REQUEST_TIMEOUT_RANGE.max
      ? { requestTimeoutMs: REQUEST_TIMEOUT_RANGE.max }
      : {}),
  };
}

const Configurations = mcpAdapterPlugin.document("configuration", {
  version: 2,
  schema: StoredConfiguration,
  keyed: true,
  persist: true,
  initial: () => ({
    value: DEFAULT_SETTINGS_VALUES,
    servers: {},
    secretsRevision: "",
    revision: 0,
  }),
  migrate: (old) => {
    const migrated = {
      ...old,
      value: isRecord(old["value"]) ? capLegacyTimeouts(old["value"]) : old["value"],
      servers: isRecord(old["servers"])
        ? Object.fromEntries(
            Object.entries(old["servers"]).map(([name, server]) => [
              name,
              isRecord(server) ? capLegacyTimeouts(server) : server,
            ]),
          )
        : old["servers"],
    };
    if (!isStoredConfiguration(migrated)) {
      throw new Error("Stored MCP adapter settings are invalid.");
    }
    return migrated;
  },
  checkpointWhen: () => true,
});

const StoredSecretRefs = obj({
  tokens: map(str()),
  retired: arr(str()),
});

const SecretRefs = mcpAdapterPlugin.document("server-secrets", {
  version: 1,
  schema: StoredSecretRefs,
  keyed: true,
  persist: true,
  initial: () => ({ tokens: {}, retired: [] }),
  checkpointWhen: () => true,
});

const SettingsStore = mcpAdapterPlugin.local("configuration", {
  version: 1,
  params: {},
  members: {
    configurations: keyed(StoredConfiguration),
    set: method(obj({ thing: McpAdapterSettingsId, patch: SettingsPatch }), ConfigureResult),
    upsertServer: method(obj({ thing: McpAdapterSettingsId, input: UpsertServerInput })),
    removeServer: method(obj({ thing: McpAdapterSettingsId, input: RemoveServerInput })),
    readSecrets: method(
      obj({ thing: McpAdapterSettingsId }),
      obj({
        snapshot: AdapterSettingsSnapshot,
        secrets: map(DecryptedServerSecrets),
        unavailable: arr(str()),
      }),
    ),
    clear: method(obj({ thing: McpAdapterSettingsId })),
  },
});

const WRITTEN: Applied = { kind: "written" };

interface SecretPlan {
  readonly metadata: SecretMetadata;
  readonly action: "keep" | "clear" | "replace";
  readonly payload?: DecryptedServerSecrets;
}

class PerThingQueue {
  readonly #tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    const current = previous.then(fn, fn);
    const slot: { tail?: Promise<void> } = {};
    const settled = (async () => {
      try {
        await current;
      } catch {
        // Callers observe rejection through `current`; the queue tail only tracks completion.
      } finally {
        if (slot.tail !== undefined && this.#tails.get(key) === slot.tail) {
          this.#tails.delete(key);
        }
      }
    })();
    slot.tail = settled;
    this.#tails.set(key, settled);
    return current;
  }
}

async function readSecretForMerge(
  secrets: Reference<typeof Secrets>,
  thing: McpAdapterSettingsId,
  token: string,
  ctx: Context,
): Promise<DecryptedServerSecrets> {
  try {
    return await withSecret(secrets, { thing, token }, decodeSecretPayload, ctx);
  } catch (error) {
    if (valueUnavailable(error) || error instanceof InvalidSecretPayloadError) {
      throw new Error(
        "Existing server secrets could not be decrypted from Pi Secrets. Clear or re-enter all stored credentials for this server before saving.",
        { cause: error },
      );
    }
    throw error;
  }
}

async function readSecretForWorker(
  secrets: Reference<typeof Secrets>,
  thing: McpAdapterSettingsId,
  token: string,
  ctx: Context,
): Promise<
  | { readonly ok: true; readonly payload: DecryptedServerSecrets }
  | { readonly ok: false; readonly unavailable: true }
> {
  try {
    return {
      ok: true,
      payload: await withSecret(secrets, { thing, token }, decodeSecretPayload, ctx),
    };
  } catch (error) {
    if (valueUnavailable(error) || error instanceof InvalidSecretPayloadError) {
      return { ok: false, unavailable: true };
    }
    throw error;
  }
}

async function putSecretPayload(
  secrets: Reference<typeof Secrets>,
  thing: McpAdapterSettingsId,
  payload: DecryptedServerSecrets,
  ctx: Context,
): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  try {
    return await secrets.put({ thing, value: bytes }, ctx);
  } finally {
    bytes.fill(0);
  }
}

async function planServerSecrets(input: {
  readonly ctx: Context;
  readonly secrets: Reference<typeof Secrets>;
  readonly thing: McpAdapterSettingsId;
  readonly existingServer: PublicMcpServer | undefined;
  readonly existingToken: string | undefined;
  readonly server: UpsertMcpServer;
}): Promise<SecretPlan> {
  const { ctx, secrets, thing, existingServer, existingToken, server } = input;
  if (!hasSecretMutation(existingServer, server)) {
    return { metadata: metadataOfServer(existingServer), action: "keep" };
  }
  let existingPayload: DecryptedServerSecrets = {};
  if (existingToken !== undefined && preservesAnyExistingSecret(existingServer, server)) {
    existingPayload = await readSecretForMerge(secrets, thing, existingToken, ctx);
  }
  const nextPayload =
    server.kind === "http"
      ? mergeHttpSecrets(existingPayload, server)
      : mergeStdioSecrets(existingPayload, server);
  if (!hasAnySecret(nextPayload)) {
    return { metadata: metadataOfPayload(nextPayload), action: "clear" };
  }
  return { metadata: metadataOfPayload(nextPayload), action: "replace", payload: nextPayload };
}

function applySecretTokenTransition(input: {
  readonly refDraft: Static<typeof StoredSecretRefs>;
  readonly configDraft: Static<typeof StoredConfiguration>;
  readonly name: string;
  readonly previousName: string | undefined;
  readonly action: SecretPlan["action"];
  readonly newToken: string | undefined;
}): void {
  const { refDraft, configDraft, name, previousName, action, newToken } = input;
  const oldToken =
    previousName !== undefined ? getOwnRecordValue(refDraft.tokens, previousName) : undefined;
  const nextToken = action === "clear" ? undefined : (newToken ?? oldToken);
  if (nextToken === oldToken && (oldToken === undefined || previousName === name)) {
    return;
  }
  // Chord transaction drafts are proxies. Define own properties on a plain copy, then assign it.
  const tokens = { ...refDraft.tokens };
  if (previousName !== undefined) {
    delete tokens[previousName];
  }
  if (oldToken !== undefined && oldToken !== nextToken) {
    refDraft.retired.push(oldToken);
  }
  if (nextToken !== undefined) {
    setOwnRecordValue(tokens, name, nextToken);
  }
  refDraft.tokens = tokens;
  configDraft.secretsRevision = uuidv7();
}

async function cleanupRetiredSecrets(
  secrets: Reference<typeof Secrets>,
  secretRefs: {
    readonly get: (
      key: string,
      context: Context,
    ) => Promise<Static<typeof StoredSecretRefs> | undefined>;
    readonly change: (
      key: string,
      fn: (draft: Static<typeof StoredSecretRefs>) => void,
      context: Context,
    ) => Promise<unknown>;
  },
  thing: McpAdapterSettingsId,
): Promise<void> {
  const stored = await secretRefs.get(thing, BACKGROUND_CONTEXT);
  if (stored === undefined || stored.retired.length === 0) {
    return;
  }
  const removed: string[] = [];
  for (const token of stored.retired) {
    try {
      await secrets.remove({ thing, token }, BACKGROUND_CONTEXT);
      removed.push(token);
    } catch (error) {
      if (valueUnavailable(error)) {
        removed.push(token);
      } else {
        reportError("MCP adapter secret cleanup", error, BACKGROUND_CONTEXT);
      }
    }
  }
  if (removed.length > 0) {
    await secretRefs.change(
      thing,
      (draft) => {
        draft.retired = draft.retired.filter((token) => !removed.includes(token));
      },
      BACKGROUND_CONTEXT,
    );
  }
}

async function removeUncommittedToken(
  secrets: Reference<typeof Secrets>,
  thing: McpAdapterSettingsId,
  token: string,
): Promise<void> {
  await secrets.remove({ thing, token }, BACKGROUND_CONTEXT).catch((error: unknown) => {
    if (!valueUnavailable(error)) {
      reportError("MCP adapter uncommitted secret cleanup", error, BACKGROUND_CONTEXT);
    }
  });
}

function filterActiveServerSecrets(
  server: PublicMcpServer,
  payload: DecryptedServerSecrets,
): DecryptedServerSecrets {
  if (server.kind === "stdio") {
    const names = new Set(server.secretEnvNames);
    const env = Object.fromEntries(
      Object.entries(payload.env ?? {}).filter(([name]) => names.has(name)),
    );
    return { env };
  }
  const names = new Set(server.secretHeaderNames.map((name) => name.toLowerCase()));
  const headers = Object.fromEntries(
    Object.entries(payload.headers ?? {}).filter(([name]) => names.has(name.toLowerCase())),
  );
  return {
    ...(serverUsesBearerToken(server) && payload.bearerToken !== undefined
      ? { bearerToken: payload.bearerToken }
      : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };
}

async function resolveWorkerSecrets(input: {
  readonly ctx: Context;
  readonly secrets: Reference<typeof Secrets>;
  readonly thing: McpAdapterSettingsId;
  readonly servers: Readonly<Record<string, PublicMcpServer>>;
  readonly tokens: Readonly<Record<string, string>>;
}): Promise<{
  readonly secrets: Record<string, DecryptedServerSecrets>;
  readonly unavailable: string[];
}> {
  const activeEntries = Object.entries(input.servers).filter(([, server]) =>
    serverNeedsActiveSecrets(server),
  );
  if (activeEntries.length === 0) {
    return { secrets: {}, unavailable: [] };
  }
  const secrets: Record<string, DecryptedServerSecrets> = {};
  const unavailable: string[] = [];
  for (const [serverName, server] of activeEntries) {
    const token = getOwnRecordValue(input.tokens, serverName);
    if (token === undefined) {
      unavailable.push(serverName);
      continue;
    }
    const outcome = await readSecretForWorker(input.secrets, input.thing, token, input.ctx);
    if (!outcome.ok) {
      unavailable.push(serverName);
      continue;
    }
    const active = filterActiveServerSecrets(server, outcome.payload);
    if (!hasRequiredServerSecrets(server, active)) {
      unavailable.push(serverName);
      continue;
    }
    setOwnRecordValue(secrets, serverName, active);
  }
  return { secrets, unavailable };
}

function assertExpectedServerRevision(
  existingServer: PublicMcpServer | undefined,
  expectedServerRevision: number | undefined,
): void {
  if (
    expectedServerRevision !== undefined &&
    (existingServer === undefined ||
      (existingServer.revision ?? LEGACY_SERVER_REVISION) !== expectedServerRevision)
  ) {
    throw invalid(
      "args",
      "This MCP server was modified while you were editing it. Close and reopen it to load the latest version before saving.",
    );
  }
}

function isSettingsId(value: string): value is McpAdapterSettingsId {
  return checkValue(McpAdapterSettingsId, value) === undefined;
}

export function serveAdapterSettings(host: RoamServerHost): void {
  host.serve(SettingsStore, (_params, self) => {
    const configurations = self.document(Configurations);
    const secretRefs = self.document(SecretRefs);
    const secrets = self.get(Secrets, {});
    const policy = policySnapshot(self);
    const queue = new PerThingQueue();
    const sweptThings = new Set<McpAdapterSettingsId>();
    let startupSweep: Promise<boolean> | undefined;

    const sweepThingLocked = async (
      thing: McpAdapterSettingsId,
      ctx: Context,
    ): Promise<boolean> => {
      if (sweptThings.has(thing)) {
        return true;
      }
      try {
        const stored = await secretRefs.get(thing, ctx);
        const configuration = await configurations.get(thing, ctx);
        const activeTokens = configuration === undefined ? [] : Object.values(stored?.tokens ?? {});
        await secrets.keepOnly({ thing, tokens: activeTokens }, ctx);
        if (stored !== undefined && configuration === undefined) {
          await secretRefs.retire(thing, ctx);
        } else if (stored !== undefined && stored.retired.length > 0) {
          await secretRefs.change(
            thing,
            (draft) => {
              draft.retired = [];
            },
            ctx,
          );
        }
        sweptThings.add(thing);
        return true;
      } catch (error) {
        reportError("MCP adapter secret startup sweep", error, ctx);
        return false;
      }
    };

    const runStartupSweep = (ctx: Context): Promise<boolean> => {
      startupSweep ??= (async () => {
        let ok = true;
        try {
          const things = new Set<McpAdapterSettingsId>();
          for await (const key of secretRefs.keys(ctx)) {
            if (isSettingsId(key)) {
              things.add(key);
            }
          }
          for await (const key of configurations.keys(ctx)) {
            if (isSettingsId(key)) {
              things.add(key);
            }
          }
          for (const thing of things) {
            const swept = await queue.run(thing, () => sweepThingLocked(thing, ctx));
            if (!swept) {
              ok = false;
            }
          }
        } catch (error) {
          ok = false;
          reportError("MCP adapter secret startup sweep", error, ctx);
        }
        if (!ok) {
          startupSweep = undefined;
        }
        return ok;
      })();
      return startupSweep;
    };

    const ensureSweptForWrite = async (thing: McpAdapterSettingsId): Promise<void> => {
      const globalOk = await runStartupSweep(BACKGROUND_CONTEXT);
      if (!globalOk) {
        await runStartupSweep(BACKGROUND_CONTEXT);
      }
      if (!sweptThings.has(thing)) {
        await queue.run(thing, () => sweepThingLocked(thing, BACKGROUND_CONTEXT));
      }
    };

    self.open(
      async (ctx) => {
        await runStartupSweep(ctx);
      },
      () => undefined,
    );

    return {
      configurations,
      set: ({ thing, patch }, ctx) =>
        self.tx(async (tx) => {
          const draft = await tx.draft(configurations, thing);
          const next = { ...draft.value, ...patch };
          const edits = SETTING_FIELD_NAMES.map((field) => ({
            field,
            from: draft.value[field],
            to: next[field],
          }));
          tx.check(() => checkLocks(policy, McpAdapterSettingsKind.name, thing, edits, ctx));
          draft.value = next;
          const nextRevision = draft.revision + 1;
          draft.revision = nextRevision;
          return { revision: nextRevision };
        }, ctx),

      upsertServer: async ({ thing, input }, ctx) => {
        await ensureSweptForWrite(thing);
        return queue.run(thing, async () => {
          const name = validateServerName(input.name);
          const previousName =
            input.previousName !== undefined ? validateServerName(input.previousName) : undefined;
          const currentConfig = await configurations.get(thing, ctx);
          const existingServers = currentConfig?.servers ?? {};
          assertServerTargetName(existingServers, name, previousName);

          const existingServer =
            previousName !== undefined
              ? getOwnRecordValue(existingServers, previousName)
              : undefined;
          assertExpectedServerRevision(existingServer, input.expectedServerRevision);
          const existingToken =
            previousName !== undefined
              ? getOwnRecordValue((await secretRefs.get(thing, ctx))?.tokens ?? {}, previousName)
              : undefined;

          const plan = await planServerSecrets({
            ctx,
            secrets,
            thing,
            existingServer,
            existingToken,
            server: input.server,
          });
          const publicServer = buildPublicServer(input.server, plan.metadata);

          let newToken: string | undefined;
          if (plan.action === "replace" && plan.payload !== undefined) {
            newToken = await putSecretPayload(secrets, thing, plan.payload, ctx);
          }

          try {
            await self.tx(async (tx) => {
              const configDraft = await tx.draft(configurations, thing);
              const refDraft = await tx.draft(secretRefs, thing);
              assertServerTargetName(configDraft.servers, name, previousName);
              const currentServer =
                previousName !== undefined
                  ? getOwnRecordValue(configDraft.servers, previousName)
                  : undefined;
              assertExpectedServerRevision(currentServer, input.expectedServerRevision);
              const fromServers = clonePublicServers(configDraft.servers);
              const nextServers: Record<string, PublicMcpServer> = { ...fromServers };
              if (previousName !== undefined && previousName !== name) {
                delete nextServers[previousName];
              }
              const nextRevision = configDraft.revision + 1;
              setOwnRecordValue(nextServers, name, { ...publicServer, revision: nextRevision });
              tx.check(() =>
                checkLocks(
                  policy,
                  McpAdapterSettingsKind.name,
                  thing,
                  [{ field: "servers", from: fromServers, to: nextServers }],
                  ctx,
                ),
              );
              configDraft.servers = nextServers;
              configDraft.revision = nextRevision;
              applySecretTokenTransition({
                refDraft,
                configDraft,
                name,
                previousName,
                action: plan.action,
                newToken,
              });
              return null;
            }, ctx);
          } catch (error) {
            if (newToken !== undefined) {
              await removeUncommittedToken(secrets, thing, newToken);
            }
            throw error;
          }

          await cleanupRetiredSecrets(secrets, secretRefs, thing);
          return null;
        });
      },

      removeServer: async ({ thing, input }, ctx) => {
        await ensureSweptForWrite(thing);
        return queue.run(thing, async () => {
          const name = validateServerName(input.name);
          await self.tx(async (tx) => {
            const configDraft = await tx.draft(configurations, thing);
            const refDraft = await tx.draft(secretRefs, thing);
            const existing = getOwnRecordValue(configDraft.servers, name);
            if (existing === undefined) {
              return null;
            }
            assertExpectedServerRevision(existing, input.expectedServerRevision);
            const fromServers = clonePublicServers(configDraft.servers);
            const nextServers: Record<string, PublicMcpServer> = { ...fromServers };
            delete nextServers[name];
            tx.check(() =>
              checkLocks(
                policy,
                McpAdapterSettingsKind.name,
                thing,
                [{ field: "servers", from: fromServers, to: nextServers }],
                ctx,
              ),
            );
            configDraft.servers = nextServers;
            configDraft.revision += 1;
            applySecretTokenTransition({
              refDraft,
              configDraft,
              name,
              previousName: name,
              action: "clear",
              newToken: undefined,
            });
            return null;
          }, ctx);
          await cleanupRetiredSecrets(secrets, secretRefs, thing);
          return null;
        });
      },

      readSecrets: ({ thing }, ctx) =>
        queue.run(thing, async () => {
          const atomic = await self.tx(async (tx) => {
            const configDraft = await tx.draft(configurations, thing);
            const refDraft = await tx.draft(secretRefs, thing);
            return {
              snapshot: {
                values: { ...configDraft.value },
                servers: clonePublicServers(configDraft.servers),
                secretsRevision: configDraft.secretsRevision,
                revision: configDraft.revision,
              },
              tokens: { ...refDraft.tokens },
            };
          }, ctx);
          const { secrets: resolvedSecrets, unavailable } = await resolveWorkerSecrets({
            ctx,
            secrets,
            thing,
            servers: atomic.snapshot.servers,
            tokens: atomic.tokens,
          });
          return { snapshot: atomic.snapshot, secrets: resolvedSecrets, unavailable };
        }),

      clear: ({ thing }, ctx) =>
        queue.run(thing, async () => {
          sweptThings.delete(thing);
          await configurations.retire(thing, ctx);
          await secrets.keepOnly({ thing, tokens: [] }, ctx);
          await secretRefs.retire(thing, ctx);
          return null;
        }),
    };
  });

  host.serve(
    McpAdapterServerSecrets,
    ({ session }, principal, _admitted, self) => {
      const store = self.get(SettingsStore, {});
      const caller = callerOfPrincipal(principal);
      const answers = givesTo(self, session, caller);
      return {
        read: async ({ thing }, ctx) => {
          const given = answers.value;
          const canRead = Object.hasOwn(given, thing)
            ? given[thing]?.ticks.includes("read") === true
            : false;
          if (!canRead) {
            throw forbidden("This session cannot read these MCP adapter settings.");
          }
          return store.readSecrets({ thing }, ctx);
        },
      };
    },
    {
      admit: ({ session }, principal) =>
        constant(
          principal.kind === "worker" && principal.session === session
            ? allow({})
            : deny("Only the session's worker can read its MCP server secrets."),
        ),
    },
  );

  thingServer(host, McpAdapterSettingsKind, {
    implement: ({ thing, self }) => {
      const store = self.get(SettingsStore, {});
      const stored = store.configurations.at(thing);
      function field<K extends keyof typeof settingFields>(key: K) {
        return self.derive([stored], ([{ value }]) => value[key]);
      }
      return {
        includeNativePi: () => field("includeNativePi"),
        hostConfigDiscovery: () => field("hostConfigDiscovery"),
        toolPrefix: () => field("toolPrefix"),
        disableProxyTool: () => field("disableProxyTool"),
        directTools: () => field("directTools"),
        freezeDirectTools: () => field("freezeDirectTools"),
        exposeResources: () => field("exposeResources"),
        exposeSkills: () => field("exposeSkills"),
        autoAuth: () => field("autoAuth"),
        traceEnabled: () => field("traceEnabled"),
        idleTimeout: () => field("idleTimeout"),
        requestTimeoutMs: () => field("requestTimeoutMs"),
        servers: () => self.derive([stored], ([{ servers }]) => servers),
        secretsRevision: () => self.derive([stored], ([{ secretsRevision }]) => secretsRevision),
        revision: () => self.derive([stored], ([{ revision }]) => revision),
        configure: (patch, ctx) => store.set({ thing, patch }, ctx),
        upsertServer: (input, ctx) => store.upsertServer({ thing, input }, ctx),
        removeServer: (input, ctx) => store.removeServer({ thing, input }, ctx),
      };
    },
    making: async ({ thing, input }, ctx) => {
      if (Object.keys(input).length === 0) {
        return;
      }
      await (await ctx.get(SettingsStore, {})).set({ thing, patch: input }, ctx);
    },
    deleted: async (thing, ctx) => {
      await (await ctx.get(SettingsStore, {})).clear({ thing }, ctx);
    },
    policy: {
      value: {
        fields: settingFields,
        read: async (thing, ctx) =>
          (await (await ctx.get(SettingsStore, {})).configurations.get(thing, ctx))?.value ??
          DEFAULT_SETTINGS_VALUES,
        apply: async (thing, patch, ctx) => {
          const validPatch: Record<string, unknown> = {};
          for (const key of SETTING_FIELD_NAMES) {
            if (Object.hasOwn(patch, key)) {
              validPatch[key] = patch[key];
            }
          }
          if (checkValue(SettingsPatch, validPatch) !== undefined) {
            throw invalid("args", "Invalid MCP adapter settings policy patch.");
          }
          await (await ctx.get(SettingsStore, {})).set({ thing, patch: validPatch }, ctx);
          return Object.fromEntries(Object.keys(patch).map((field) => [field, WRITTEN]));
        },
      },
      lock: { withholds: ["edit"] },
    },
  });
}
