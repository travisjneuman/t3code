/**
 * Fork add-on(ndev-icons): resolve ndev source-tree app icons for every brand
 * using repository-relative paths from `scripts/lib/fork-brand-assets.mjs`,
 * extracted from `DesktopAssets.ts`.
 *
 * @module desktop/fork/desktopAssetsHooks
 */
import { FORK_BRAND_ASSET_PATHS } from "../../../../scripts/lib/fork-brand-assets.mjs";
import type * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

const sourceTreeIconPaths = {
  ico: FORK_BRAND_ASSET_PATHS.windowsIconIco,
  macPng: FORK_BRAND_ASSET_PATHS.macIconPng,
  universalPng: FORK_BRAND_ASSET_PATHS.universalIconPng,
} as const;

export function resolveForkSourceTreeIconPath(
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  ext: "ico" | "icns" | "png",
): string | undefined {
  if (environment.isPackaged || ext === "icns") return undefined;
  const fileName =
    ext === "ico"
      ? sourceTreeIconPaths.ico
      : environment.platform === "darwin"
        ? sourceTreeIconPaths.macPng
        : sourceTreeIconPaths.universalPng;
  return environment.path.join(environment.rootDir, fileName);
}
