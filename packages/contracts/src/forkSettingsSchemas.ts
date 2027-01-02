/**
 * Fork add-on(core): fork-owned settings schema fields, defaults, and helpers
 * extracted from settings.ts to keep upstream diffs minimal.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
export {
  AGENT_NULLABLE_PROJECT_SETTING_KEYS,
  AGENT_PROJECT_SCOPED_SETTING_KEYS,
  AgentSettingsOptionalFields,
} from "./forkAgentSettings.ts"; // Fork add-on(agent-instructions)
import { CodexHiddenModelsSettingFields } from "./forkCodexSettings.ts"; // Fork add-on(codex-hidden-models)
import { ForkServerSettingsFields, ForkServerSettingsPatchFields } from "./forkServerSettings.ts"; // Fork add-on(core)

export { ForkServerSettingsPatchFields };

/** Fork add-on(compact-cards): client settings fields added by the fork. */
export const ForkClientSettingsFields = {
  /** One panel width for every thread and Other Agents session by default. */
  sharedPanelWidth: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
};

/** Fork add-on(removable-providers): default enabled flag for removable providers. */
export const REMOVABLE_PROVIDER_DEFAULT_ENABLED = false;

const ForkDisabledByDefaultEnabledField = Schema.Boolean.pipe(
  Schema.withDecodingDefault(Effect.succeed(REMOVABLE_PROVIDER_DEFAULT_ENABLED)),
  Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
);

/** Fork add-on(removable-providers,codex-hidden-models): applies fork defaults and fields to CodexSettings. */
export function withForkCodexSettings<
  const Fields extends Schema.Struct.Fields & {
    readonly enabled: Schema.Top;
  },
>(schema: Schema.Struct<Fields>) {
  const formSchema = Schema.resolveAnnotations(schema)?.providerSettingsFormSchema;
  const mapped = schema.mapFields((fields) => ({
    ...fields,
    enabled: ForkDisabledByDefaultEnabledField,
    ...CodexHiddenModelsSettingFields,
  }));
  return formSchema === undefined
    ? mapped
    : mapped.pipe(Schema.annotate({ providerSettingsFormSchema: formSchema }));
}

const ForkUsageHistoryRetentionDays = Schema.Union([
  Schema.Int.check(Schema.isGreaterThan(0)),
  Schema.Literal("unlimited"),
]).pipe(Schema.withDecodingDefault(Effect.succeed("unlimited" as const)));

/** Fork add-on(core,usage-all-time): spreads fork server settings fields and sets unlimited retention default. */
export function withForkServerSettings<
  const Fields extends Schema.Struct.Fields & {
    readonly usageHistoryRetentionDays: Schema.Top;
  },
>(schema: Schema.Struct<Fields>) {
  return schema.mapFields((fields) => ({
    ...fields,
    ...ForkServerSettingsFields,
    usageHistoryRetentionDays: ForkUsageHistoryRetentionDays,
  }));
}

const FORK_DISABLED_PROVIDER_DRIVERS = ["claudeAgent", "hermes", "openbot"] as const;
const FORK_ENABLED_DEFAULT_INSTANCES = ["codex"] as const;

/** Fork add-on(removable-providers,hermes,openbot): builds provider default sets with fork overrides. */
export function makeForkProviderDefaultSets(
  upstreamDisabledDrivers: ReadonlyArray<ProviderDriverKind>,
): {
  readonly disabledDrivers: ReadonlySet<ProviderDriverKind>;
  readonly enabledDefaultInstances: ReadonlySet<ProviderInstanceId>;
} {
  return {
    disabledDrivers: new Set([
      ...upstreamDisabledDrivers,
      ...FORK_DISABLED_PROVIDER_DRIVERS.map((driver) => ProviderDriverKind.make(driver)),
    ]),
    enabledDefaultInstances: new Set(
      FORK_ENABLED_DEFAULT_INSTANCES.map((instanceId) => ProviderInstanceId.make(instanceId)),
    ),
  };
}
