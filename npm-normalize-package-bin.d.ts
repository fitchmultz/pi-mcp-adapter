declare module "npm-normalize-package-bin" {
  interface PackageWithBin {
    name?: unknown;
    bin?: unknown;
    [key: string]: unknown;
  }

  interface NormalizedPackageWithBin extends Omit<PackageWithBin, "bin"> {
    bin?: Record<string, string>;
  }

  export default function normalizePackageBin<T extends PackageWithBin>(
    pkg: T,
  ): Omit<T, "bin"> & { bin?: Record<string, string> };
}
