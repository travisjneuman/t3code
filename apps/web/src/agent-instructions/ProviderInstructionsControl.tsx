/**
 * The Agents "Provider instructions" row body: pick a provider, then write text
 * only its agents receive, after the additional instructions. Entries are keyed
 * by driver kind, so every instance of a provider shares one text.
 * Fork add-on: agent instructions.
 */
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ServerProvider } from "@t3tools/contracts/server";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "../components/settings/useScopedSettings";
import { Textarea } from "../components/ui/textarea";
import { useStableCallback } from "../hooks/useStableCallback";
import { ChoiceSelect } from "./ChoiceSelect";

/** Installed provider kinds, plus any that already have text. Antigravity is left out. */
function providerKinds(
  providers: ReadonlyArray<ServerProvider>,
  instructions: Readonly<Record<string, string>>,
): ReadonlyArray<string> {
  const kinds = new Set<string>(providers.map((provider) => provider.driver));
  for (const [kind, text] of Object.entries(instructions)) if (text !== "") kinds.add(kind);
  kinds.delete("antigravity");
  return [...kinds];
}

export function ProviderInstructionsControl({
  providers,
  scopeKey,
}: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly scopeKey: string;
}) {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["agentProviderInstructions"]);
  const kinds = providerKinds(providers, settings.agentProviderInstructions);
  const [picked, setPicked] = useState<string | null>(null);
  const kind = picked !== null && kinds.includes(picked) ? picked : (kinds[0] ?? null);
  if (kind === null) {
    return (
      <p className="mt-3 pb-3.5 text-sm text-muted-foreground">
        No providers are set up.{" "}
        <Link to="/settings/providers" className="underline underline-offset-2">
          Set one up in Providers
        </Link>
      </p>
    );
  }
  const current = settings.agentProviderInstructions[kind] ?? "";
  const labelOf = (candidate: string) =>
    PROVIDER_DISPLAY_NAMES[candidate as keyof typeof PROVIDER_DISPLAY_NAMES] ?? candidate;

  return (
    <div className="mt-3 flex max-w-2xl flex-col gap-2 pb-3.5">
      <ChoiceSelect
        value={kind}
        options={kinds.map((candidate) => {
          const filled = (settings.agentProviderInstructions[candidate] ?? "") !== "";
          return [candidate, `${labelOf(candidate)}${filled ? " •" : ""}`] as const;
        })}
        ariaLabel="Provider"
        onChange={setPicked}
      />
      <ProviderInstructionsTextarea
        key={`${scopeKey}:${kind}`}
        label={labelOf(kind)}
        savedValue={current}
        mixed={mixed}
        onSave={(next) => {
          // Records merge on save, so an empty string clears this provider's entry.
          updateSettings({ agentProviderInstructions: { [kind]: next } });
        }}
      />
    </div>
  );
}

/**
 * Controlled draft textarea keyed by scope and provider so background setting
 * pushes never remount mid-typing and scope/provider switches reset cleanly.
 */
function ProviderInstructionsTextarea({
  label,
  savedValue,
  mixed,
  onSave,
}: {
  readonly label: string;
  readonly savedValue: string;
  readonly mixed: boolean;
  readonly onSave: (next: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const commit = useStableCallback(() => {
    const currentDraft = draftRef.current;
    if (currentDraft === null) return;
    draftRef.current = null;
    setDraft(null);
    const next = currentDraft.trim();
    if (mixed ? next !== "" : next !== savedValue) {
      onSave(next);
    }
  });

  useEffect(() => {
    window.addEventListener("pagehide", commit);
    return () => window.removeEventListener("pagehide", commit);
  }, [commit]);

  return (
    <Textarea
      aria-label={`${label} instructions`}
      rows={3}
      value={draft ?? (mixed ? "" : savedValue)}
      placeholder={
        mixed
          ? "Mixed. Enter instructions to apply to all selected targets."
          : `Only ${label} agents get this text.`
      }
      onChange={(event) => {
        draftRef.current = event.target.value;
        setDraft(event.target.value);
      }}
      onBlur={commit}
    />
  );
}
