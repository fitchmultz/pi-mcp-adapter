declare module "npm-normalize-package-bin" {
  interface PackageWithBin {
    name?: unknown;
    bin?: unknown;
    [key: string]: unknown;
  }

  export default function normalizePackageBin<T extends PackageWithBin>(
    pkg: T,
  ): Omit<T, "bin"> & { bin?: Record<string, string> };
}
