/**
 * Settings › Providers › Hermes Agent: models, T3 tools switch, and proxied global
 * Hermes config, keys, and custom endpoints. Fork add-on: Hermes provider.
 */
import { useAtomValue } from "@effect/atom-react";
import { withProviderConfig } from "@t3tools/client-runtime/provider-instance-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HermesDashboardInput } from "@t3tools/contracts/forkExports";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { msg, part, plural, T, useGT, useMessages, type Msg } from "gt-react";
import { useEffect, useState } from "react";

import { FoldedSettingsSection } from "../components/settings/FoldedSettingsSection";
import { SettingsRow } from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Switch } from "../components/ui/switch";
import { toastManager } from "../components/ui/toast";
import { useStableCallback } from "../hooks/useStableCallback";
import { ensureLocalApi } from "../localApi";
import { desktopNetworkAccessStateAtom } from "../state/desktopNetworkAccess";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { HermesModelsSection } from "./HermesModelsSection";
import {
  HERMES_DEFAULT_AGENT_NAME,
  hermesDashboard,
  hermesT3Tools,
  runHermes,
} from "./hermesSessions";

type Target = { readonly environmentId: EnvironmentId; readonly instanceId: ProviderInstanceId };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Calls one dashboard route; the response body, or null after an error toast. */
const dashboard = async (
  target: Target,
  method: HermesDashboardInput["method"],
  path: string,
  failureTitle: string,
  body?: unknown,
): Promise<unknown> => {
  const result = await runHermes(
    hermesDashboard,
    target.environmentId,
    { instanceId: target.instanceId, method, path, ...(body === undefined ? {} : { body }) },
    failureTitle,
  );
  return result === null ? null : result.body;
};

/** The row a dashboard section shows until its first load succeeds. */
function DashboardPendingRow(props: {
  readonly loadingTitle: string;
  readonly failed: boolean;
  readonly onRetry: () => Promise<void>;
}) {
  const gt = useGT();
  const [retrying, setRetrying] = useState(false);
  if (!props.failed) {
    return (
      <SettingsRow title={props.loadingTitle} description={gt`Needs the dashboard URL above.`} />
    );
  }
  return (
    <SettingsRow
      title={gt`Couldn't reach the ${{ product: HERMES_DEFAULT_AGENT_NAME }} dashboard`}
      description={gt`Check the dashboard URL above.`}
      control={
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={retrying}
          onClick={() => {
            setRetrying(true);
            void props.onRetry().finally(() => setRetrying(false));
          }}
        >
          {retrying ? <T>Retrying</T> : <T>Retry</T>}
        </Button>
      }
    />
  );
}

const NEEDS_MANAGE_ACCESS = msg("Needs provider management access on this connection.");

/** Stands in for a dashboard section the connection may not reach, so it never loads. */
function NeedsManageAccessRow(props: { readonly title: string }) {
  const m = useMessages();
  return <SettingsRow title={props.title} description={m(NEEDS_MANAGE_ACCESS)} />;
}

/** The Hermes part of a provider's page, reading and saving `hiddenProviders` in its config. */
export function HermesInstanceSettings({
  instance,
  onUpdate,
  onHiddenModelsChange,
  ...props
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly onUpdate: (next: ProviderInstanceConfig) => Promise<boolean>;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly onHiddenModelsChange: (
    next: ReadonlyArray<string>,
    affectedModels: ReadonlyArray<string>,
  ) => Promise<boolean>;
  readonly readOnly: boolean;
  readonly canWritePreferences: boolean;
}) {
  const config = isRecord(instance.config) ? instance.config : {};
  const hiddenProviders = Array.isArray(config.hiddenProviders)
    ? config.hiddenProviders.filter((entry): entry is string => typeof entry === "string")
    : [];
  return (
    <HermesSettingsSection
      {...props}
      config={instance.config}
      hiddenProviders={hiddenProviders}
      onHiddenProvidersChange={(next) =>
        void onUpdate(withProviderConfig(instance, { ...config, hiddenProviders: next }))
      }
      onHiddenModelsChange={(next, affected) => void onHiddenModelsChange(next, affected ?? [])}
    />
  );
}

function HermesSettingsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  /** The instance's stored config, for the T3 tools switch. */
  readonly config: unknown;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly hiddenProviders: ReadonlyArray<string>;
  readonly onHiddenProvidersChange: (next: ReadonlyArray<string>) => void;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly onHiddenModelsChange: (
    next: ReadonlyArray<string>,
    affectedModels?: ReadonlyArray<string>,
  ) => void;
  readonly readOnly: boolean;
  readonly canWritePreferences: boolean;
}) {
  const gt = useGT();
  const target = { environmentId: props.environmentId, instanceId: props.instanceId };
  const id = `provider-instance-${props.instanceId}-hermes`;
  const mayUseDashboard = useAtomValue(hermesDashboard.permissionAtom(props.environmentId));
  const maySetT3Tools = useAtomValue(hermesT3Tools.permissionAtom(props.environmentId));
  const t3Tools = isRecord(props.config) && props.config.t3Tools === true;
  const t3ToolsUrl =
    isRecord(props.config) && typeof props.config.t3ToolsUrl === "string"
      ? props.config.t3ToolsUrl
      : "";
  const t3ToolsCleanupPending =
    !t3Tools &&
    isRecord(props.config) &&
    typeof props.config.t3ToolsRestore === "string" &&
    props.config.t3ToolsRestore !== "";
  const hermesConfigTitle = gt`${{ product: HERMES_DEFAULT_AGENT_NAME }} config`;
  const hermesKeysTitle = gt`${{ product: HERMES_DEFAULT_AGENT_NAME }} keys`;
  const customEndpointsTitle = gt`Custom endpoints`;
  return (
    <>
      <HermesModelsSection {...props} target={target} />
      <div
        inert={props.readOnly}
        aria-disabled={props.readOnly || undefined}
        className={props.readOnly ? "grid gap-6 opacity-50 select-none" : "grid gap-6"}
      >
        <FoldedSettingsSection
          id={`${id}-t3-tools`}
          title={gt`T3 tools`}
          summary={
            t3Tools
              ? gt`On · API server only`
              : t3ToolsCleanupPending
                ? gt`Off · clean-up unfinished`
                : gt`Off`
          }
        >
          <HermesT3Tools
            target={target}
            enabled={t3Tools}
            cleanupPending={t3ToolsCleanupPending}
            url={t3ToolsUrl}
            canChange={maySetT3Tools}
          />
        </FoldedSettingsSection>
        <FoldedSettingsSection
          id={`${id}-config`}
          title={hermesConfigTitle}
          summary={gt`Global: Discord, cron and the CLI use it too`}
        >
          {mayUseDashboard ? (
            <HermesConfigForm target={target} />
          ) : (
            <NeedsManageAccessRow title={hermesConfigTitle} />
          )}
        </FoldedSettingsSection>
        <FoldedSettingsSection id={`${id}-keys`} title={hermesKeysTitle} summary={gt`Write-only`}>
          {mayUseDashboard ? (
            <HermesKeys target={target} />
          ) : (
            <NeedsManageAccessRow title={hermesKeysTitle} />
          )}
        </FoldedSettingsSection>
        <FoldedSettingsSection
          id={`${id}-endpoints`}
          title={customEndpointsTitle}
          summary={gt`OpenAI-compatible gateways`}
        >
          {mayUseDashboard ? (
            <HermesEndpoints target={target} />
          ) : (
            <NeedsManageAccessRow title={customEndpointsTitle} />
          )}
        </FoldedSettingsSection>
      </div>
    </>
  );
}

const isLoopbackHost = (hostname: string) =>
  hostname === "localhost" || hostname === "[::1]" || hostname.startsWith("127.");

/** The T3 `/mcp` address Hermes is likely to reach: this Mac's Tailscale address first. */
const suggestedMcpUrl = (
  endpoints: ReadonlyArray<AdvertisedEndpoint>,
  isPrimary: boolean,
): string => {
  const available = (prefix: string) =>
    endpoints.find((endpoint) => endpoint.id.startsWith(prefix) && endpoint.status === "available");
  const endpoint = available("tailscale-magicdns:") ?? available("tailscale-ip:");
  if (endpoint !== undefined) return new URL("/mcp", endpoint.httpBaseUrl).href;
  const { protocol, hostname, origin } = window.location;
  return isPrimary && protocol.startsWith("http") && !isLoopbackHost(hostname)
    ? `${origin}/mcp`
    : "";
};

const isHttpUrl = (text: string) => {
  try {
    return ["http:", "https:"].includes(new URL(text).protocol);
  } catch {
    return false;
  }
};

/** Gives Hermes's API server T3's thread tools at the T3 address Hermes can reach. */
function HermesT3Tools(props: {
  readonly target: Target;
  readonly enabled: boolean;
  readonly cleanupPending: boolean;
  readonly url: string;
  readonly canChange: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isPrimary = props.target.environmentId === primaryEnvironmentId;
  const network = useEnvironmentQuery(
    window.desktopBridge && isPrimary ? desktopNetworkAccessStateAtom : null,
  );
  const suggested = suggestedMcpUrl(network.data?.advertisedEndpoints ?? [], isPrimary);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const url = (props.enabled ? props.url : (draft ?? (props.url || suggested))).trim();

  const toggle = async (enabled: boolean) => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      enabled
        ? [
            gt`Give ${{ product: HERMES_DEFAULT_AGENT_NAME }} T3 tools?`,
            gt`T3 adds a ${{ server: "t3-code" }} MCP server to ${{ product: HERMES_DEFAULT_AGENT_NAME }} for its API server only, pins Discord, cron, the CLI and every other platform to no MCP servers, and restarts the ${{ product: HERMES_DEFAULT_AGENT_NAME }} gateway, so Discord drops for a moment.`,
          ].join("\n")
        : [
            gt`Take T3 tools away from ${{ product: HERMES_DEFAULT_AGENT_NAME }}?`,
            gt`T3 removes the ${{ server: "t3-code" }} server and its key, puts back each platform's toolsets, and restarts the ${{ product: HERMES_DEFAULT_AGENT_NAME }} gateway, so Discord drops for a moment.`,
          ].join("\n"),
    );
    if (!confirmed) return;
    setBusy(true);
    const result = await runHermes(
      hermesT3Tools,
      props.target.environmentId,
      { instanceId: props.target.instanceId, enabled, ...(enabled ? { url } : {}) },
      enabled ? gt`Could not turn on T3 tools` : gt`Could not turn off T3 tools`,
    );
    setBusy(false);
    if (result === null) return;
    setDraft(null);
    toastManager.add({
      type: "success",
      title: enabled ? gt`T3 tools are on` : gt`T3 tools are off`,
      description: result.restarted
        ? gt`The ${{ product: HERMES_DEFAULT_AGENT_NAME }} gateway is restarting.`
        : gt`${{ product: HERMES_DEFAULT_AGENT_NAME }} refused to restart its gateway, so it picks up the change on its own shortly.`,
    });
  };

  const finishCleanup = async () => {
    setBusy(true);
    const result = await runHermes(
      hermesT3Tools,
      props.target.environmentId,
      { instanceId: props.target.instanceId, enabled: false },
      gt`Could not finish ${{ product: HERMES_DEFAULT_AGENT_NAME }} clean-up`,
    );
    setBusy(false);
    if (result === null) return;
    toastManager.add({
      type: "success",
      title: gt`${{ product: HERMES_DEFAULT_AGENT_NAME }} clean-up finished`,
      description: result.restarted
        ? gt`The ${{ product: HERMES_DEFAULT_AGENT_NAME }} gateway is restarting.`
        : gt`${{ product: HERMES_DEFAULT_AGENT_NAME }} refused to restart its gateway, so it picks up the change on its own shortly.`,
    });
  };

  return (
    <>
      <SettingsRow
        title={gt`T3 tools`}
        status={props.cleanupPending ? gt`Clean-up unfinished` : undefined}
        description={
          props.canChange
            ? gt`Lets ${{ product: HERMES_DEFAULT_AGENT_NAME }} start and steer T3 coworker threads while one of its T3 threads runs a turn. Only ${{ product: HERMES_DEFAULT_AGENT_NAME }}'s API server gets them.`
            : m(NEEDS_MANAGE_ACCESS)
        }
        control={
          <div className="flex items-center gap-2">
            <Input
              size="sm"
              className="w-64"
              placeholder="https://<mac>.ts.net/mcp"
              aria-label={gt`T3 address ${{ product: HERMES_DEFAULT_AGENT_NAME }} uses`}
              spellCheck={false}
              disabled={!props.canChange || props.enabled || busy}
              value={url}
              onChange={(event) => setDraft(event.target.value)}
            />
            <Switch
              aria-label={gt`T3 tools`}
              checked={props.enabled}
              disabled={!props.canChange || busy || (!props.enabled && !isHttpUrl(url))}
              onCheckedChange={(checked) => void toggle(checked)}
            />
          </div>
        }
      />
      {props.cleanupPending ? (
        <SettingsRow
          title={gt`Clean-up unfinished`}
          description={gt`T3 access is off; ${{ product: HERMES_DEFAULT_AGENT_NAME }} still has the old ${{ server: "t3-code" }} entry or pinned toolsets.`}
          control={
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!props.canChange || busy}
              onClick={() => void finishCleanup()}
            >
              {busy ? <T>Cleaning up</T> : <T>Finish clean-up</T>}
            </Button>
          }
        />
      ) : null}
    </>
  );
}

interface SchemaField {
  readonly type: string;
  readonly description: string;
  readonly category: string;
  readonly options?: ReadonlyArray<string>;
}

const readPath = (config: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), config);

/** The changed dotted paths as the nested object Hermes deep-merges. */
const nestedPatch = (changes: ReadonlyMap<string, unknown>) => {
  const root: Record<string, unknown> = {};
  for (const [path, value] of changes) {
    const keys = path.split(".");
    let node = root;
    for (const key of keys.slice(0, -1)) {
      const child = node[key];
      node = isRecord(child) ? child : (node[key] = {});
    }
    node[keys.at(-1)!] = value;
  }
  return root;
};

const parseField = (
  field: SchemaField,
  raw: string,
): { value: unknown } | { error: string | Msg } => {
  if (field.type === "number") {
    const value = Number(raw);
    return raw.trim() !== "" && Number.isFinite(value)
      ? { value }
      : { error: msg("Enter a number.") };
  }
  if (field.type === "list" || field.type === "object") {
    try {
      const value: unknown = JSON.parse(raw);
      const ok = field.type === "list" ? Array.isArray(value) : isRecord(value);
      return ok
        ? { value }
        : {
            error: field.type === "list" ? msg("Enter a JSON array.") : msg("Enter a JSON object."),
          };
    } catch {
      return { error: msg("Enter valid JSON.") };
    }
  }
  return { value: raw };
};

const displayValue = (field: SchemaField, value: unknown): string =>
  field.type === "list" || field.type === "object"
    ? JSON.stringify(value ?? (field.type === "list" ? [] : {}))
    : value === undefined || value === null
      ? ""
      : String(value);

/** Hermes's schema-driven config form, one category at a time. */
function HermesConfigForm(props: { readonly target: Target }) {
  const gt = useGT();
  const m = useMessages();
  const [schema, setSchema] = useState<{
    readonly fields: ReadonlyArray<readonly [string, SchemaField]>;
    readonly categories: ReadonlyArray<string>;
  } | null>(null);
  const [config, setConfig] = useState<unknown>(null);
  const [failed, setFailed] = useState(false);
  const [category, setCategory] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [changes, setChanges] = useState<ReadonlyMap<string, unknown>>(new Map());
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(new Map());
  const [saving, setSaving] = useState(false);

  const load = useStableCallback(
    async (environmentId: EnvironmentId, instanceId: ProviderInstanceId) => {
      const target = { environmentId, instanceId };
      const [schemaBody, configBody] = await Promise.all([
        dashboard(
          target,
          "GET",
          "/api/config/schema",
          gt`Could not load the ${{ product: HERMES_DEFAULT_AGENT_NAME }} config schema`,
        ),
        dashboard(
          target,
          "GET",
          "/api/config",
          gt`Could not load the ${{ product: HERMES_DEFAULT_AGENT_NAME }} config`,
        ),
      ]);
      if (!isRecord(schemaBody) || !isRecord(schemaBody.fields) || configBody === null) {
        setFailed(true);
        return;
      }
      setFailed(false);
      const fields = Object.entries(schemaBody.fields).flatMap(([path, entry]) =>
        isRecord(entry) && typeof entry.type === "string"
          ? [
              [
                path,
                {
                  type: entry.type,
                  description: typeof entry.description === "string" ? entry.description : path,
                  category: typeof entry.category === "string" ? entry.category : "general",
                  ...(Array.isArray(entry.options)
                    ? {
                        options: entry.options.filter(
                          (option): option is string => typeof option === "string",
                        ),
                      }
                    : {}),
                },
              ] as const,
            ]
          : [],
      );
      const present = new Set(fields.map(([, field]) => field.category));
      const ordered = Array.isArray(schemaBody.category_order)
        ? schemaBody.category_order.filter(
            (entry): entry is string => typeof entry === "string" && present.has(entry),
          )
        : [];
      const categories = [
        ...ordered,
        ...[...present].filter((entry) => !ordered.includes(entry)).toSorted(),
      ];
      setSchema({ fields, categories });
      setConfig(configBody);
      setCategory((current) => current ?? categories[0] ?? null);
      setChanges(new Map());
      setDrafts(new Map());
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the Hermes config schema and values over RPC for the selected instance.
  useEffect(() => {
    void load(props.target.environmentId, props.target.instanceId);
  }, [load, props.target.environmentId, props.target.instanceId]);

  if (schema === null) {
    return (
      <DashboardPendingRow
        loadingTitle={gt`Loading ${{ product: HERMES_DEFAULT_AGENT_NAME }} config`}
        failed={failed}
        onRetry={() => load(props.target.environmentId, props.target.instanceId)}
      />
    );
  }

  const query = filter.trim().toLowerCase();
  const visible = schema.fields.filter(([path, field]) =>
    query === ""
      ? field.category === category
      : path.toLowerCase().includes(query) || field.description.toLowerCase().includes(query),
  );
  const valueOf = (path: string) =>
    changes.has(path) ? changes.get(path) : readPath(config, path);
  const change = (path: string, value: unknown) =>
    setChanges((previous) => new Map(previous).set(path, value));
  const commitDraft = (path: string, field: SchemaField) => {
    const raw = drafts.get(path);
    if (raw === undefined) return;
    const parsed = parseField(field, raw);
    if ("error" in parsed) {
      toastManager.add({ type: "error", title: path, description: m(parsed.error) });
      return;
    }
    change(path, parsed.value);
  };

  const save = async () => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      [
        gt`${plural(
          { count: changes.size },
          {
            one: part`Save ${{ count: changes.size }} ${{ product: HERMES_DEFAULT_AGENT_NAME }} setting?`,
            other: part`Save ${{ count: changes.size }} ${{ product: HERMES_DEFAULT_AGENT_NAME }} settings?`,
          },
        )}`,
        gt`This changes ${{ product: HERMES_DEFAULT_AGENT_NAME }} everywhere, including Discord and cron.`,
      ].join("\n"),
    );
    if (!confirmed) return;
    setSaving(true);
    const result = await dashboard(
      props.target,
      "PUT",
      "/api/config",
      gt`Could not save the ${{ product: HERMES_DEFAULT_AGENT_NAME }} config`,
      {
        config: nestedPatch(changes),
      },
    );
    setSaving(false);
    if (result === null) return;
    toastManager.add({
      type: "success",
      title: gt`${{ product: HERMES_DEFAULT_AGENT_NAME }} config saved`,
    });
    await load(props.target.environmentId, props.target.instanceId);
  };

  return (
    <>
      <SettingsRow
        title={gt`Category`}
        description={gt`Changes apply to ${{ product: HERMES_DEFAULT_AGENT_NAME }} on its host, for every chat and job.`}
        control={
          <div className="flex flex-wrap items-center gap-2">
            <Input
              size="sm"
              className="w-40"
              placeholder={gt`Search settings`}
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
            <Select
              value={category ?? ""}
              onValueChange={(value) => value !== null && setCategory(value)}
            >
              <SelectTrigger
                aria-label={gt`${{ product: HERMES_DEFAULT_AGENT_NAME }} config category`}
                className="w-36"
                size="sm"
              >
                <SelectValue>{category}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {schema.categories.map((entry) => (
                  <SelectItem key={entry} value={entry}>
                    {entry}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Button
              type="button"
              size="sm"
              disabled={changes.size === 0 || saving}
              onClick={() => void save()}
            >
              {saving ? (
                <T>Saving</T>
              ) : changes.size > 0 ? (
                gt`Save (${{ count: changes.size }})`
              ) : (
                <T>Save</T>
              )}
            </Button>
          </div>
        }
      />
      {visible.map(([path, field]) => {
        const value = valueOf(path);
        const control =
          field.type === "boolean" ? (
            <Switch
              aria-label={path}
              checked={value === true}
              onCheckedChange={(checked) => change(path, checked)}
            />
          ) : field.type === "select" && field.options !== undefined ? (
            <Select
              value={displayValue(field, value)}
              onValueChange={(next) => next !== null && change(path, next)}
            >
              <SelectTrigger aria-label={path} className="w-48" size="sm">
                <SelectValue>{displayValue(field, value) || gt`Default`}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {field.options.map((option) => (
                  <SelectItem key={option} value={option}>
                    {option || gt`Default`}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : (
            <Input
              size="sm"
              className="w-56"
              aria-label={path}
              spellCheck={false}
              value={drafts.get(path) ?? displayValue(field, value)}
              onChange={(event) =>
                setDrafts((previous) => new Map(previous).set(path, event.target.value))
              }
              onBlur={() => commitDraft(path, field)}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitDraft(path, field);
              }}
            />
          );
        return (
          <SettingsRow
            key={path}
            title={<code className="text-xs">{path}</code>}
            description={field.description}
            status={changes.has(path) ? gt`Unsaved` : undefined}
            control={control}
          />
        );
      })}
    </>
  );
}

interface EnvKey {
  readonly name: string;
  readonly isSet: boolean;
  readonly description: string;
  readonly label: string;
}

/** Hermes's `.env` keys: set or remove, never read back. */
function HermesKeys(props: { readonly target: Target }) {
  const gt = useGT();
  const [keys, setKeys] = useState<ReadonlyArray<EnvKey> | null>(null);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState("");
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(new Map());
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  const load = useStableCallback(
    async (environmentId: EnvironmentId, instanceId: ProviderInstanceId) => {
      const body = await dashboard(
        { environmentId, instanceId },
        "GET",
        "/api/env",
        gt`Could not load ${{ product: HERMES_DEFAULT_AGENT_NAME }} keys`,
      );
      if (!isRecord(body)) {
        setFailed(true);
        return;
      }
      setFailed(false);
      setKeys(
        Object.entries(body)
          .flatMap(([name, entry]) =>
            isRecord(entry) && entry.channel_managed !== true
              ? [
                  {
                    name,
                    isSet: entry.is_set === true,
                    description: typeof entry.description === "string" ? entry.description : "",
                    label:
                      typeof entry.provider_label === "string" && entry.provider_label !== ""
                        ? entry.provider_label
                        : typeof entry.category === "string"
                          ? entry.category
                          : "",
                  },
                ]
              : [],
          )
          .toSorted(
            (left, right) =>
              Number(right.isSet) - Number(left.isSet) || left.name.localeCompare(right.name),
          ),
      );
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches Hermes environment key statuses over RPC for the selected instance.
  useEffect(() => {
    void load(props.target.environmentId, props.target.instanceId);
  }, [load, props.target.environmentId, props.target.instanceId]);

  const setKey = async (name: string, value: string) => {
    if (value === "") return;
    setBusy(name);
    const result = await dashboard(props.target, "PUT", "/api/env", gt`Could not set ${{ name }}`, {
      key: name,
      value,
    });
    setBusy(null);
    if (result === null) return;
    setDrafts((previous) => {
      const next = new Map(previous);
      next.delete(name);
      return next;
    });
    toastManager.add({ type: "success", title: gt`${{ name }} saved` });
    await load(props.target.environmentId, props.target.instanceId);
  };

  const removeKey = async (name: string) => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Remove ${{ name }} from ${{ product: HERMES_DEFAULT_AGENT_NAME }}?`,
      {
        variant: "destructive",
      },
    );
    if (!confirmed) return;
    setBusy(name);
    const result = await dashboard(
      props.target,
      "DELETE",
      "/api/env",
      gt`Could not remove ${{ name }}`,
      {
        key: name,
      },
    );
    setBusy(null);
    if (result !== null) await load(props.target.environmentId, props.target.instanceId);
  };

  if (keys === null) {
    return (
      <DashboardPendingRow
        loadingTitle={gt`Loading ${{ product: HERMES_DEFAULT_AGENT_NAME }} keys`}
        failed={failed}
        onRetry={() => load(props.target.environmentId, props.target.instanceId)}
      />
    );
  }
  const query = filter.trim().toLowerCase();
  const visible = keys.filter(
    (key) =>
      (query === "" ? key.isSet : true) &&
      (query === "" ||
        key.name.toLowerCase().includes(query) ||
        key.label.toLowerCase().includes(query) ||
        key.description.toLowerCase().includes(query)),
  );
  const addName = newName.trim().toUpperCase();

  return (
    <>
      <SettingsRow
        title={gt`Keys`}
        description={gt`Values are never shown here. Search to find a key that is not set yet.`}
        control={
          <Input
            size="sm"
            className="w-48"
            placeholder={gt`Search keys`}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        }
      />
      {visible.map((key) => (
        <SettingsRow
          key={key.name}
          title={<code className="text-xs">{key.name}</code>}
          description={[key.label, key.description].filter(Boolean).join(" · ") || undefined}
          status={key.isSet ? gt`Set` : gt`Not set`}
          control={
            <div className="flex items-center gap-1">
              <Input
                size="sm"
                type="password"
                autoComplete="off"
                className="w-44"
                placeholder={key.isSet ? gt`Replace value` : gt`Value`}
                aria-label={gt`${{ name: key.name }} value`}
                value={drafts.get(key.name) ?? ""}
                onChange={(event) =>
                  setDrafts((previous) => new Map(previous).set(key.name, event.target.value))
                }
                onKeyDown={(event) => {
                  if (event.key === "Enter") void setKey(key.name, drafts.get(key.name) ?? "");
                }}
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy !== null || (drafts.get(key.name) ?? "") === ""}
                onClick={() => void setKey(key.name, drafts.get(key.name) ?? "")}
              >
                <T>Save</T>
              </Button>
              {key.isSet ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-destructive"
                  disabled={busy !== null}
                  onClick={() => void removeKey(key.name)}
                >
                  <T>Remove</T>
                </Button>
              ) : null}
            </div>
          }
        />
      ))}
      <SettingsRow
        title={gt`Add a key`}
        description={gt`Any name ${{ product: HERMES_DEFAULT_AGENT_NAME }} reads from its ${{ file: ".env" }} file.`}
        control={
          <div className="flex items-center gap-1">
            <Input
              size="sm"
              className="w-40"
              placeholder="NAME"
              spellCheck={false}
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
            />
            <Input
              size="sm"
              type="password"
              autoComplete="off"
              className="w-40"
              placeholder={gt`Value`}
              aria-label={gt`New key value`}
              value={drafts.get("\u0000new") ?? ""}
              onChange={(event) =>
                setDrafts((previous) => new Map(previous).set("\u0000new", event.target.value))
              }
            />
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={
                busy !== null || !/^[A-Z_][A-Z0-9_]*$/.test(addName) || !drafts.get("\u0000new")
              }
              onClick={() =>
                void setKey(addName, drafts.get("\u0000new") ?? "").then(() => {
                  setNewName("");
                  setDrafts((previous) => {
                    const next = new Map(previous);
                    next.delete("\u0000new");
                    return next;
                  });
                })
              }
            >
              <T>Add</T>
            </Button>
          </div>
        }
      />
    </>
  );
}

interface Endpoint {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly modelCount: number;
  readonly hasApiKey: boolean;
  readonly isCurrent: boolean;
}

const EMPTY_ENDPOINT_DRAFT = { name: "", baseUrl: "", model: "", apiKey: "" };

/** OpenAI-compatible endpoints Hermes routes to, such as a free gateway. */
function HermesEndpoints(props: { readonly target: Target }) {
  const gt = useGT();
  const [endpoints, setEndpoints] = useState<ReadonlyArray<Endpoint> | null>(null);
  const [failed, setFailed] = useState(false);
  const [draft, setDraft] = useState(EMPTY_ENDPOINT_DRAFT);
  const [busy, setBusy] = useState(false);

  const load = useStableCallback(
    async (environmentId: EnvironmentId, instanceId: ProviderInstanceId) => {
      const body = await dashboard(
        { environmentId, instanceId },
        "GET",
        "/api/providers/custom-endpoints",
        gt`Could not load custom endpoints`,
      );
      if (!isRecord(body) || !Array.isArray(body.endpoints)) {
        setFailed(true);
        return;
      }
      setFailed(false);
      setEndpoints(
        body.endpoints.flatMap((entry) =>
          isRecord(entry) && typeof entry.id === "string"
            ? [
                {
                  id: entry.id,
                  name: typeof entry.name === "string" ? entry.name : entry.id,
                  baseUrl: typeof entry.base_url === "string" ? entry.base_url : "",
                  model: typeof entry.model === "string" ? entry.model : "",
                  modelCount: Array.isArray(entry.models) ? entry.models.length : 0,
                  hasApiKey: entry.has_api_key === true,
                  isCurrent: entry.is_current === true,
                },
              ]
            : [],
        ),
      );
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches Hermes custom endpoints over RPC for the selected instance.
  useEffect(() => {
    void load(props.target.environmentId, props.target.instanceId);
  }, [load, props.target.environmentId, props.target.instanceId]);

  const run = async (
    method: HermesDashboardInput["method"],
    path: string,
    title: string,
    body?: unknown,
  ) => {
    setBusy(true);
    const result = await dashboard(props.target, method, path, title, body);
    setBusy(false);
    if (result !== null) await load(props.target.environmentId, props.target.instanceId);
    return result !== null;
  };

  const add = async () => {
    const ok = await run(
      "POST",
      "/api/providers/custom-endpoints",
      gt`Could not add the endpoint`,
      {
        name: draft.name.trim(),
        base_url: draft.baseUrl.trim(),
        model: draft.model.trim(),
        ...(draft.apiKey === "" ? {} : { api_key: draft.apiKey }),
        discover_models: true,
      },
    );
    if (ok) setDraft(EMPTY_ENDPOINT_DRAFT);
  };

  const remove = async (endpoint: Endpoint) => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Remove the ${{ name: endpoint.name }} endpoint from ${{ product: HERMES_DEFAULT_AGENT_NAME }}?`,
      {
        variant: "destructive",
      },
    );
    if (confirmed) {
      await run(
        "DELETE",
        `/api/providers/custom-endpoints/${endpoint.id}`,
        gt`Could not remove the endpoint`,
      );
    }
  };

  const makeDefault = async (endpoint: Endpoint) => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      [
        gt`Make ${{ name: endpoint.name }} ${{ product: HERMES_DEFAULT_AGENT_NAME }}'s default model?`,
        gt`Discord and cron use the default too.`,
      ].join("\n"),
    );
    if (confirmed) {
      await run(
        "POST",
        `/api/providers/custom-endpoints/${endpoint.id}/activate`,
        gt`Could not make the endpoint the default`,
      );
    }
  };

  if (endpoints === null) {
    return (
      <DashboardPendingRow
        loadingTitle={gt`Loading endpoints`}
        failed={failed}
        onRetry={() => load(props.target.environmentId, props.target.instanceId)}
      />
    );
  }
  const canAdd =
    draft.name.trim() !== "" &&
    /^https?:\/\//.test(draft.baseUrl.trim()) &&
    draft.model.trim() !== "";

  return (
    <>
      {endpoints.map((endpoint) => {
        const modelLabel = endpoint.model || gt`no model`;
        const modelCountLabel = gt`${plural(
          { count: endpoint.modelCount },
          {
            one: part`${{ count: endpoint.modelCount }} model`,
            other: part`${{ count: endpoint.modelCount }} models`,
          },
        )}`;
        const keyLabel = endpoint.hasApiKey ? gt`key set` : gt`no key`;
        return (
          <SettingsRow
            key={endpoint.id}
            title={endpoint.name}
            description={`${endpoint.baseUrl} · ${modelLabel} · ${modelCountLabel} · ${keyLabel}`}
            status={endpoint.isCurrent ? gt`Default` : undefined}
            control={
              <div className="flex items-center gap-1">
                {!endpoint.isCurrent ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    disabled={busy}
                    onClick={() => void makeDefault(endpoint)}
                  >
                    <T>Make default</T>
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-destructive"
                  disabled={busy}
                  onClick={() => void remove(endpoint)}
                >
                  <T>Remove</T>
                </Button>
              </div>
            }
          />
        );
      })}
      <SettingsRow
        title={gt`Add an endpoint`}
        description={gt`${{ product: HERMES_DEFAULT_AGENT_NAME }} lists its models. Leave the key blank for a gateway that needs none.`}
        control={
          <div className="grid grid-cols-2 gap-1">
            <Input
              size="sm"
              placeholder={gt`Name`}
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
            <Input
              size="sm"
              placeholder="https://gateway/v1"
              spellCheck={false}
              value={draft.baseUrl}
              onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
            />
            <Input
              size="sm"
              placeholder={gt`Model`}
              spellCheck={false}
              value={draft.model}
              onChange={(event) => setDraft({ ...draft, model: event.target.value })}
            />
            <Input
              size="sm"
              type="password"
              autoComplete="off"
              placeholder={gt`API key (optional)`}
              value={draft.apiKey}
              onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
            />
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="col-span-2"
              disabled={busy || !canAdd}
              onClick={() => void add()}
            >
              <T>Add endpoint</T>
            </Button>
          </div>
        }
      />
    </>
  );
}
