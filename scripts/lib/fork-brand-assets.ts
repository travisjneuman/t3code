// Fork-owned: ndev brand asset mappings for web and desktop builds.
// Keeps fork artwork overrides separate from upstream's `BRAND_ASSET_PATHS`.
import { FORK_BRAND_ASSET_PATHS } from "./fork-brand-assets.mjs";

export interface ForkDesktopBuildIconAssets {
  readonly macIconPng: string;
  readonly linuxIconPng: string;
  readonly windowsIconIco: string;
}

export interface ForkIconOverride {
  readonly sourceRelativePath: string;
  readonly targetRelativePath: string;
}

export interface WebIconMap {
  readonly faviconIco: string;
  readonly favicon16Png: string;
  readonly favicon32Png: string;
  readonly appleTouchIconPng: string;
  readonly icon192Png: string;
  readonly icon512Png: string;
}

const WEB_ICON_TARGET_FILENAMES: WebIconMap = {
  faviconIco: "favicon.ico",
  favicon16Png: "favicon-16x16.png",
  favicon32Png: "favicon-32x32.png",
  appleTouchIconPng: "apple-touch-icon.png",
  icon192Png: "icon-192x192.png",
  icon512Png: "icon-512x512.png",
};

const FORK_WEB_ICON_SOURCE_PATHS: WebIconMap = {
  faviconIco: FORK_BRAND_ASSET_PATHS.faviconIco,
  favicon16Png: FORK_BRAND_ASSET_PATHS.favicon16Png,
  favicon32Png: FORK_BRAND_ASSET_PATHS.favicon32Png,
  appleTouchIconPng: FORK_BRAND_ASSET_PATHS.appleTouchIconPng,
  icon192Png: FORK_BRAND_ASSET_PATHS.webIcon192Png,
  icon512Png: FORK_BRAND_ASSET_PATHS.webIcon512Png,
};

export function resolveForkDesktopBuildIconAssets(_version: string): ForkDesktopBuildIconAssets {
  return {
    macIconPng: FORK_BRAND_ASSET_PATHS.macIconPng,
    linuxIconPng: FORK_BRAND_ASSET_PATHS.universalIconPng,
    windowsIconIco: FORK_BRAND_ASSET_PATHS.windowsIconIco,
  };
}

export function resolveWebIconOverridesFromSources(
  sourcePaths: WebIconMap,
  targetFilenames: WebIconMap,
  targetDirectory: string,
): ReadonlyArray<ForkIconOverride> {
  return [
    {
      sourceRelativePath: sourcePaths.faviconIco,
      targetRelativePath: `${targetDirectory}/${targetFilenames.faviconIco}`,
    },
    {
      sourceRelativePath: sourcePaths.favicon16Png,
      targetRelativePath: `${targetDirectory}/${targetFilenames.favicon16Png}`,
    },
    {
      sourceRelativePath: sourcePaths.favicon32Png,
      targetRelativePath: `${targetDirectory}/${targetFilenames.favicon32Png}`,
    },
    {
      sourceRelativePath: sourcePaths.appleTouchIconPng,
      targetRelativePath: `${targetDirectory}/${targetFilenames.appleTouchIconPng}`,
    },
    {
      sourceRelativePath: sourcePaths.icon192Png,
      targetRelativePath: `${targetDirectory}/${targetFilenames.icon192Png}`,
    },
    {
      sourceRelativePath: sourcePaths.icon512Png,
      targetRelativePath: `${targetDirectory}/${targetFilenames.icon512Png}`,
    },
  ];
}

// Every web brand serves the fork's ndev icons; Icon Composer's upstream export uses
// `resolveWebIconOverridesFromSources` directly with upstream's development icon map.
export function resolveForkWebIconOverrides(
  _brand: string,
  targetDirectory: string,
): ReadonlyArray<ForkIconOverride> {
  return resolveWebIconOverridesFromSources(
    FORK_WEB_ICON_SOURCE_PATHS,
    WEB_ICON_TARGET_FILENAMES,
    targetDirectory,
  );
}
