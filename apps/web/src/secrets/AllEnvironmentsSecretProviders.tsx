/**
 * Settings -> Secrets view when "All environments" is selected.
 * Fans out create/update/delete across every connected environment and reports
 * per-host outcomes. Fork add-on: all-environments-secrets.
 */
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import { PlusIcon } from "lucide-react";
import { useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";

import type { EnvironmentPresentation } from "../state/environments";
import { OnePasswordIcon, type Icon } from "../components/Icons";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { Button } from "../components/ui/button";
import { RedactedSensitiveText } from "../components/settings/RedactedSensitiveText";
import { SecretProviderDialog } from "../components/settings/SecretProviderDialog";
import { classifySecretProvider } from "../components/settings/SecretProviderDialog.logic";
import { secretProviderUses } from "../components/settings/SecretsSettings.logic";
import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import { useAllEnvironmentsSecrets } from "./useAllEnvironmentsSecrets";

const SECRET_PROVIDER_KINDS: Readonly<
  Record<string, { readonly name: string; readonly icon: Icon }>
> = {
  one_password: { name: "1Password", icon: OnePasswordIcon },
};

export function AllEnvironmentsSecretProviders({
  connectedEnvironments,
}: {
  readonly connectedEnvironments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const {
    eligibleEnvironments,
    unsupportedEnvironments,
    entries,
    existingIds,
    isBusy,
    lastFanOut,
    saveSecretProvider,
    removeSecretProvider,
    clearLastFanOut,
  } = useAllEnvironmentsSecrets(connectedEnvironments);
  const lead = eligibleEnvironments[0] ?? connectedEnvironments[0]!;
  const [dialog, setDialog] = useState<
    null | { readonly mode: "add" } | { readonly mode: "edit"; readonly id: SecretProviderId }
  >(null);
  const editingEntry =
    dialog?.mode === "edit" ? entries.find((entry) => entry.id === dialog.id) : undefined;
  const editing = editingEntry ? { id: editingEntry.id, config: editingEntry.config } : undefined;

  return (
    <>
      <SettingsSection
        {...setting("secret-providers")}
        headerAction={
          eligibleEnvironments.length > 0 ? (
            <Button
              size="xs"
              variant="outline"
              disabled={isBusy}
              onClick={() => setDialog({ mode: "add" })}
            >
              <PlusIcon className="size-3" aria-hidden />
              <T>Add provider</T>
            </Button>
          ) : null
        }
      >
        <p className="px-4 pt-3 text-xs text-muted-foreground">
          Changes apply to all {eligibleEnvironments.length} connected{" "}
          {eligibleEnvironments.length === 1 ? "environment" : "environments"}.
          {unsupportedEnvironments.length > 0
            ? ` (${unsupportedEnvironments.map((env) => env.label).join(", ")} need an update.)`
            : ""}
        </p>
        {lastFanOut !== null ? (
          <div className="mx-4 mt-2 rounded-md border bg-muted/40 px-3 py-2 text-xs">
            <div className="flex items-center justify-between gap-2 font-medium">
              <span>
                {lastFanOut.action === "save" ? "Saved" : "Removed"} {lastFanOut.providerLabel} —
                per-host results
              </span>
              <Button size="xs" variant="ghost" onClick={clearLastFanOut}>
                Dismiss
              </Button>
            </div>
            <ul className="mt-1 space-y-0.5 text-muted-foreground">
              {lastFanOut.results.map((result) => (
                <li key={result.environmentId}>
                  <span className="font-medium text-foreground">{result.label}:</span>{" "}
                  {result.status}
                  {result.detail ? ` — ${result.detail}` : ""}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {eligibleEnvironments.length === 0 ? (
          <SettingsRow
            title={gt`No connected environments support secret providers.`}
            description={gt`Update T3 Code on a connected environment to manage secret providers.`}
          />
        ) : entries.length === 0 ? (
          <SettingsRow
            title={gt`No secret providers configured.`}
            description={gt`Add a 1Password account, then pick it as the source of a provider variable.`}
          />
        ) : (
          entries.map(({ id, config, presentOn, missingOn }) => {
            const classified = classifySecretProvider(config);
            const kind =
              classified.kind === "unsupported"
                ? undefined
                : SECRET_PROVIDER_KINDS[classified.kind];
            const hostSummary =
              missingOn.length === 0
                ? `All ${presentOn.length} hosts`
                : `${presentOn.length} of ${eligibleEnvironments.length} hosts (${presentOn
                    .map((env) => env.label)
                    .join(", ")})`;
            return (
              <SettingsRow
                key={id}
                title={
                  <span className="flex min-w-0 items-center gap-2">
                    {kind ? (
                      <kind.icon className="size-4.5 shrink-0 text-foreground/80" aria-hidden />
                    ) : null}
                    <span className="min-w-0 wrap-anywhere">{config.label}</span>
                  </span>
                }
                description={
                  <span className="flex min-w-0 flex-wrap items-center gap-1">
                    {classified.kind === "one_password" && kind ? (
                      <>
                        <span className="shrink-0">{kind.name} ·</span>
                        <RedactedSensitiveText
                          value={classified.account}
                          ariaLabel={gt`Toggle account visibility`}
                          revealTooltip={gt`Click to reveal account`}
                          hideTooltip={gt`Click to hide account`}
                          className="max-w-full truncate"
                        />
                        <span className="shrink-0">· {hostSummary}</span>
                      </>
                    ) : (
                      <span>
                        {gt`Unsupported provider (${{ kind: config.kind }})`} · {hostSummary}
                      </span>
                    )}
                  </span>
                }
                control={
                  <div className="flex items-center gap-1">
                    {kind ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={isBusy}
                        onClick={() => setDialog({ mode: "edit", id })}
                      >
                        <T>Edit</T>
                      </Button>
                    ) : null}
                    <RemoveAllEnvironmentsSecretProviderButton
                      environments={eligibleEnvironments}
                      id={id}
                      label={config.label}
                      disabled={isBusy}
                      onConfirm={() => void removeSecretProvider(id, config.label)}
                    />
                  </div>
                }
              />
            );
          })
        )}
      </SettingsSection>
      {dialog !== null && (dialog.mode === "add" || editing !== undefined) ? (
        <SecretProviderDialog
          onClose={() => setDialog(null)}
          environmentId={lead.environmentId}
          environmentLabel={`all ${eligibleEnvironments.length} connected environments`}
          existingIds={existingIds}
          onSave={({ id, config }) => void saveSecretProvider(id, config)}
          {...(editing === undefined ? {} : { existing: editing })}
        />
      ) : null}
    </>
  );
}

function RemoveAllEnvironmentsSecretProviderButton({
  environments,
  id,
  label,
  disabled,
  onConfirm,
}: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly id: SecretProviderId;
  readonly label: string;
  readonly disabled: boolean;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  const messages = useMessages();
  const uses = environments.flatMap((environment) => {
    const settings = environment.serverConfig?.settings;
    if (!settings) return [];
    return secretProviderUses(settings, id, messages).map((use) => ({
      key: `${environment.environmentId}:${use.id}`,
      label: `${environment.label} · ${use.label}`,
    }));
  });
  return (
    <>
      <Button size="xs" variant="ghost" disabled={disabled} onClick={() => setOpen(true)}>
        <T>Remove</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{label}</Var>?
              </T>
            </AlertDialogTitle>
            {uses.length === 0 ? (
              <AlertDialogDescription>
                <T>
                  Nothing reads from <Var>{label}</Var> across connected environments. The secrets
                  themselves are untouched.
                </T>
              </AlertDialogDescription>
            ) : (
              <>
                <AlertDialogDescription>
                  <T>
                    These read from <Var>{label}</Var> and will be unset across connected
                    environments. The secrets themselves are untouched.
                  </T>
                </AlertDialogDescription>
                <ul className="max-h-48 list-disc space-y-0.5 overflow-y-auto ps-5 text-sm wrap-anywhere">
                  {uses.map((use) => (
                    <li key={use.key}>{use.label}</li>
                  ))}
                </ul>
              </>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Remove provider</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
