// oxlint-disable effecttsgo/node-builtin-import -- Standalone Git merge driver executed directly by Node before Effect/build tooling.
// Fork add-on(upstream-sync): deterministic Git custom merge driver (`merge=t3fork`),
// invoked by Git as `node scripts/git-merge-driver.ts %O %A %B %P`.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import {
  isPackageJsonPath,
  isTranslationCatalogPath,
  mergeKnipJsonc,
  mergePackageJson,
  mergeTranslationCatalogJson,
} from "../apps/desktop/src/updates/mergeAutoResolvers.ts";

const GENERATED_ROUTE_TREE_PATH = "apps/web/src/routeTree.gen.ts";
const KNIP_CONFIG_PATH = "knip.jsonc";

function readUtf8OrNull(filePath: string): string | null {
  try {
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function delegateToGitMergeFile(oursPath: string, basePath: string, theirsPath: string): never {
  const result = NodeChildProcess.spawnSync(
    "git",
    ["merge-file", "-L", "ours", "-L", "base", "-L", "theirs", "--diff3", oursPath, basePath, theirsPath],
    { stdio: "inherit" },
  );
  process.exit(result.status ?? 1);
}

function resolveDeterministically(
  relativePath: string,
  baseText: string | null,
  oursText: string | null,
  theirsText: string | null,
): string | null {
  const normalized = relativePath.replaceAll("\\", "/");
  // Git passes an empty temp file for `%O` on add/add conflicts; treat empty base as absent.
  const normalizedBase = baseText !== null && baseText.trim().length > 0 ? baseText : null;

  if (normalized === GENERATED_ROUTE_TREE_PATH) {
    return theirsText;
  }

  if (isTranslationCatalogPath(normalized)) {
    return mergeTranslationCatalogJson(normalizedBase, oursText, theirsText);
  }

  if (isPackageJsonPath(normalized)) {
    return mergePackageJson(normalizedBase, oursText, theirsText);
  }

  if (normalized === KNIP_CONFIG_PATH) {
    if (oursText === null || theirsText === null) return null;
    return mergeKnipJsonc(oursText, theirsText);
  }

  return null;
}

const [basePath, oursPath, theirsPath, relativePath = ""] = process.argv.slice(2);
if (!basePath || !oursPath || !theirsPath) {
  process.stderr.write("Usage: node scripts/git-merge-driver.ts <base> <ours> <theirs> <path>\n");
  process.exit(2);
}

try {
  const baseText = readUtf8OrNull(basePath);
  const oursText = readUtf8OrNull(oursPath);
  const theirsText = readUtf8OrNull(theirsPath);
  const merged = resolveDeterministically(relativePath, baseText, oursText, theirsText);
  if (merged !== null) {
    NodeFS.writeFileSync(oursPath, merged, "utf8");
    process.exit(0);
  }
} catch {
  // Fall through to git merge-file on any unexpected read/parse/write error.
}

delegateToGitMergeFile(oursPath, basePath, theirsPath);
