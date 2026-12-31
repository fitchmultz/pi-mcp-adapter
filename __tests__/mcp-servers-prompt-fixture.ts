import { afterEach, vi } from "vitest";
import type * as Init from "../init-catalog.ts";
import type * as HostCatalog from "../host-catalog.ts";
import type * as MetadataCacheModule from "../metadata-cache.ts";

const mocks = vi.hoisted(() => ({
  initializeMcp: vi.fn<typeof Init.initializeMcp>(),
  loadMetadataCache: vi.fn<typeof MetadataCacheModule.loadMetadataCache>(),
  flushMetadataCache: vi.fn<typeof Init.flushMetadataCache>(),
  updateStatusBar: vi.fn<typeof Init.updateStatusBar>(),
}));

// These fixtures supply a live initialization promise regardless of configured lifecycle.
vi.mock("../host-catalog.ts", async (original) => {
  const catalog = await original<typeof HostCatalog>();
  return {
    ...catalog,
    startupMode: (...args: Parameters<typeof HostCatalog.startupMode>) => ({
      ...catalog.startupMode(...args),
      deferred: false,
    }),
  };
});

vi.mock("../init-catalog.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Init>()),
  initializeMcp: mocks.initializeMcp,
  flushMetadataCache: mocks.flushMetadataCache,
  updateStatusBar: mocks.updateStatusBar,
}));

vi.mock("../metadata-cache.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof MetadataCacheModule>()),
  loadMetadataCache: mocks.loadMetadataCache,
}));

afterEach(() => {
  vi.resetAllMocks();
});

export { mocks };
