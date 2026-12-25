import {
  defaultInstanceIdForDriver,
  type ProviderInstanceConfig,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { UsageAccessRequest } from "@t3tools/contracts/usage";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

const GROK = ProviderDriverKind.make("grok");

/**
 * Grok Build runs as an ACP agent, so only a retired `grok` instance carries a Grok usage answer
 * and nothing asks for one. Ask here, on that instance's id, whenever this host has Grok CLI
 * history and no Grok instance has been answered for.
 */
export const grokHistoryAccess = Effect.fn("UsageService.grokHistoryAccess")(function* (
  settings: { readonly providerInstances: Readonly<Record<string, ProviderInstanceConfig>> },
  hostEnvironment: NodeJS.ProcessEnv,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) {
  const grokInstances = Object.entries(settings.providerInstances).filter(
    ([, instance]) => instance.driver === GROK,
  );
  if (grokInstances.some(([, instance]) => instance.usageAccess !== undefined)) return [];
  const [instanceId, instance] = grokInstances[0] ?? [defaultInstanceIdForDriver(GROK), undefined];
  const environment = yield* mergeProviderInstanceEnvironment(
    instance?.environment?.filter(({ name }) => name.toUpperCase() === "GROK_HOME"),
    hostEnvironment,
  );
  const home = yield* HostProcess.HomeDirectory;
  const dir = path.resolve(
    expandHomePath(environment.GROK_HOME?.trim() || path.join(home, ".grok"), home),
    "sessions",
  );
  const exists = yield* fileSystem.exists(dir).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return [];
  const request: UsageAccessRequest = {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: GROK,
    provider: "grok",
    paths: [dir],
  };
  return [request];
});
