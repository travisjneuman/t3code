// The fork's pieces of the desktop artifact build, imported once by
// scripts/build-desktop-artifact.ts as `Fork`.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { findEsmImportsOfExternalPackages } from "./cli-executable-imports.ts";

// fork-addons:begin export only
export {
  forkAppScheme, // Fork add-on(identity)
  REMOTE_APP_DISTRIBUTION, // Fork add-on(identity)
} from "../../apps/desktop/src/remote-apps/RemoteAppDistribution.ts";
export { withCheckoutBuildLock } from "./fork-checkout-build-lock.ts"; // Fork add-on(upstream-sync)
// fork-addons:end

export class ForkCliExecutableImportError extends Schema.TaggedError<ForkCliExecutableImportError>()(
  "ForkCliExecutableImportError",
  {
    serverDistDir: Schema.String,
    violations: Schema.Array(
      Schema.Struct({
        file: Schema.String,
        specifiers: Schema.Array(Schema.String),
      }),
    ),
  },
) {
  override get message(): string {
    if (this.violations.length === 0) {
      return `No server bundle (.mjs) files found in ${this.serverDistDir}; cannot verify CLI single-executable imports.`;
    }
    const details = this.violations
      .map(({ file, specifiers }) => `  - ${file}: ${specifiers.join(", ")}`)
      .join("\n");
    return [
      `Server CLI bundle in ${this.serverDistDir} imports non-builtin packages via ESM, which breaks Node single-executable (SEA) fleet builds:`,
      details,
      "Load file-backed runtime externals through node:module createRequire instead of static/dynamic ESM import, or ensure pure-JS dependencies stay bundled in apps/server/vite.config.ts.",
    ].join("\n");
  }
}

/**
 * Verifies every emitted server/CLI chunk resolves only Node built-ins or relative chunks via ESM,
 * catching SEA-breaking imports (such as `undici` or unbundled packages) during the Mac build
 * before pushing to fleet hosts.
 */
export const verifyCliExecutableImports = Effect.fn(
  "fork.desktopArtifact.verifyCliExecutableImports",
)(function* (serverDistDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bundleFiles = (yield* fs.readDirectory(serverDistDir))
    .filter((entry) => entry.endsWith(".mjs"))
    .sort();
  if (bundleFiles.length === 0) {
    return yield* new ForkCliExecutableImportError({ serverDistDir, violations: [] });
  }
  const violations: Array<{ readonly file: string; readonly specifiers: ReadonlyArray<string> }> =
    [];
  for (const file of bundleFiles) {
    const source = yield* fs.readFileString(path.join(serverDistDir, file));
    const specifiers = findEsmImportsOfExternalPackages(source);
    if (specifiers.length > 0) {
      violations.push({ file, specifiers });
    }
  }
  if (violations.length > 0) {
    return yield* new ForkCliExecutableImportError({ serverDistDir, violations });
  }
  yield* Effect.log(
    `[desktop-artifact] Verified SEA CLI imports across ${String(bundleFiles.length)} server bundle module(s).`,
  );
});
