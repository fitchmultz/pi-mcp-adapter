import type { ConfigSourceSpec } from "./config-contracts.ts";
import type { NativeToolExposure, ServerEntry } from "./config-types.ts";

export interface NativeExposureInput {
  readonly exposure?: NativeToolExposure;
  readonly toolExposure?: Record<string, NativeToolExposure>;
}

export interface NativeServerPolicy extends NativeExposureInput {
  readonly enabled?: boolean;
}

export function setOwnEntry<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function pickNativeServerPolicy(
  base: NativeExposureInput & { readonly enabled?: boolean },
): NativeServerPolicy {
  return {
    ...(base.enabled !== undefined ? { enabled: base.enabled } : {}),
    ...(base.exposure !== undefined ? { exposure: base.exposure } : {}),
    ...(base.toolExposure !== undefined ? { toolExposure: { ...base.toolExposure } } : {}),
  };
}

function mergeNativePolicy(
  basePolicy: NativeServerPolicy,
  override: NativeExposureInput & { readonly enabled?: boolean },
): NativeServerPolicy {
  return {
    ...basePolicy,
    ...(override.enabled !== undefined ? { enabled: override.enabled } : {}),
    ...(override.exposure !== undefined ? { exposure: override.exposure } : {}),
    ...(override.toolExposure !== undefined ? { toolExposure: { ...override.toolExposure } } : {}),
  };
}

function stripExposureOverrides(entry: ServerEntry, stripDisabled: boolean): ServerEntry {
  const next = { ...entry };
  delete next.directTools;
  delete next.includeTools;
  delete next.excludeTools;
  delete next.toolExposure;
  if (stripDisabled) {
    delete next.disabled;
  }
  return next;
}

export function updateNativePolicyTracking(
  policies: Map<string, NativeServerPolicy>,
  sourceId: ConfigSourceSpec["id"],
  layer: {
    readonly loadedPolicies?: ReadonlyMap<string, NativeServerPolicy>;
    readonly servers: Readonly<Record<string, ServerEntry>>;
    readonly hasTransport: (entry: ServerEntry) => boolean;
  },
): void {
  if (sourceId === "native-pi-global") {
    for (const [name, policy] of layer.loadedPolicies ?? []) {
      policies.set(name, policy);
    }
    return;
  }
  for (const [name, entry] of Object.entries(layer.servers)) {
    if (layer.hasTransport(entry)) {
      policies.delete(name);
      continue;
    }
    const existing = policies.get(name);
    if (existing !== undefined && entry.disabled !== undefined) {
      policies.set(name, {
        ...existing,
        enabled: !entry.disabled,
      });
    }
  }
}

function stripDisabledField(entry: ServerEntry): ServerEntry {
  const next = { ...entry };
  delete next.disabled;
  return next;
}

export function buildNativePolicyOverrideEntry(input: {
  readonly base: NativeExposureInput & { readonly enabled?: boolean };
  readonly existing: ServerEntry | undefined;
  readonly nativePolicy: NativeServerPolicy | undefined;
  readonly resolveDisabled: (enabled: boolean | undefined) => Partial<ServerEntry>;
}): { readonly entry: ServerEntry; readonly replacesExisting: boolean } {
  const { base, existing, nativePolicy, resolveDisabled } = input;
  const hasExplicitExposure = base.exposure !== undefined || base.toolExposure !== undefined;
  if (nativePolicy !== undefined && existing !== undefined) {
    const merged = mergeNativePolicy(nativePolicy, base);
    const mappedExposure = mapNativeExposureFields(merged);
    const disabledOverride = resolveDisabled(merged.enabled);
    if (!hasExplicitExposure) {
      return {
        entry: {
          ...stripDisabledField(existing),
          ...disabledOverride,
        },
        replacesExisting: true,
      };
    }
    return {
      entry: {
        ...stripExposureOverrides(existing, true),
        ...mappedExposure,
        ...disabledOverride,
      },
      replacesExisting: true,
    };
  }
  const mappedExposure = mapNativeExposureFields(base);
  const disabledOverride = resolveDisabled(base.enabled);
  if (hasExplicitExposure && existing !== undefined) {
    return {
      entry: {
        ...stripExposureOverrides(existing, base.enabled !== undefined),
        ...mappedExposure,
        ...disabledOverride,
      },
      replacesExisting: true,
    };
  }
  return {
    entry: { ...mappedExposure, ...disabledOverride },
    replacesExisting: false,
  };
}

export function mapNativeExposureFields(base: NativeExposureInput): Partial<ServerEntry> {
  const toolExposure: Record<string, NativeToolExposure> = {};
  for (const [tool, exposure] of Object.entries(base.toolExposure ?? {})) {
    setOwnEntry(toolExposure, tool, exposure);
  }
  const hasExplicitToolExposure = base.toolExposure !== undefined;
  if (hasExplicitToolExposure || base.exposure === "hidden") {
    if (!Object.hasOwn(toolExposure, "*")) {
      toolExposure["*"] = base.exposure ?? "codemode";
    }
    return { toolExposure };
  }
  if (base.exposure === "direct") {
    return { directTools: true };
  }
  if (base.exposure === "deferred") {
    return { directTools: false };
  }
  if (base.exposure === "codemode") {
    return { toolExposure: { "*": "codemode" } };
  }
  return {};
}
