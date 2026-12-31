/**
 * API Credit Budgets cards for the Usage page (`ApiCreditBudgetsSection`) and the
 * `Cmd+Shift+A` Command Center (`CompactApiCreditBudgets`).
 * Reads only already-loaded usage atoms in memory — zero extra RPCs, zero polling.
 * Fork add-on(usage-all-time).
 */
import { useAtomValue } from "@effect/atom-react";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { formatDayShort, formatUsd } from "@t3tools/shared/usageFormat";
import type { ModelTotals } from "@t3tools/shared/usageMerge";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  PencilIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
  WalletIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import type { MessageResolver } from "../i18n/messages";
import { cn } from "../lib/utils";
import { environmentPresentations } from "../state/presentation";
import {
  apiCreditBudgetsAtom,
  createBudgetId,
  describeBudgetMatcher,
  evaluateApiCreditBudgets,
  removeApiCreditBudget,
  resetApiCreditBudgets,
  sanitizeConsoleUrl,
  toLocalYmd,
  upsertApiCreditBudget,
  type ApiCreditBudget,
  type ApiCreditBudgetEvaluation,
  type ApiCreditCycleMode,
  type ApiCreditMatchKey,
  type ApiCreditPaceStatus,
} from "./apiCreditBudgets";

const MATCH_KEY_OPTIONS: ReadonlyArray<{
  readonly value: ApiCreditMatchKey;
  readonly label: string | Msg;
}> = [
  {
    value: "google",
    label: msg`${{ provider: "Google Gemini API" }} (${{ pattern: "google/*" }})`,
  },
  { value: "openai", label: msg`${{ provider: "OpenAI API" }} (${{ pattern: "openai/*" }})` },
  {
    value: "anthropic",
    label: msg`${{ provider: "Anthropic API" }} (${{ pattern: "anthropic/*" }})`,
  },
  {
    value: "openrouter",
    label: msg`${{ provider: "OpenRouter" }} (${{ pattern: "openrouter/*" }})`,
  },
  { value: "custom", label: msg("Custom route / model match") },
];

const CYCLE_MODE_OPTIONS: ReadonlyArray<{
  readonly value: ApiCreditCycleMode;
  readonly label: string | Msg;
}> = [
  { value: "calendar-month", label: msg("Calendar month (1st)") },
  { value: "monthly-day", label: msg("Monthly reset day") },
  { value: "rolling-pool", label: msg("Rolling credit pool") },
];

function paceBarClass(status: ApiCreditPaceStatus): string {
  switch (status) {
    case "over":
      return "bg-destructive";
    case "hot":
      return "bg-orange-500";
    case "warm":
      return "bg-amber-500";
    case "ok":
      return "bg-emerald-500";
  }
}

function paceTextClass(status: ApiCreditPaceStatus): string {
  switch (status) {
    case "over":
      return "text-destructive-foreground";
    case "hot":
      return "text-warning-foreground";
    case "warm":
      return "text-amber-600 dark:text-amber-400";
    case "ok":
      return "text-emerald-600 dark:text-emerald-400";
  }
}

function formatResetCountdown(
  daysRemaining: number | null,
  cycleMode: ApiCreditCycleMode,
  resolve: MessageResolver,
): string {
  if (cycleMode === "rolling-pool" || daysRemaining === null) {
    return resolve(msg("Rolling pool"));
  }
  return resolve(msg`Resets in ${{ days: daysRemaining }}d`);
}

function formatCompactReset(
  daysRemaining: number | null,
  cycleMode: ApiCreditCycleMode,
  resolve: MessageResolver,
): string {
  if (cycleMode === "rolling-pool" || daysRemaining === null) {
    return resolve(msg({ context: "short label for rolling credit pool" })`rolling`);
  }
  return resolve(msg`↻ ${{ days: daysRemaining }}d`);
}

interface BudgetDraft {
  readonly id: string | null;
  readonly label: string;
  readonly matchKey: ApiCreditMatchKey;
  readonly customMatch: string;
  readonly creditPoolUsd: string;
  readonly spendCapUsd: string;
  readonly cycleMode: ApiCreditCycleMode;
  readonly resetDay: string;
  readonly anchorBalanceUsd: string;
  readonly anchorDate: string;
  readonly consoleUrl: string;
}

function draftFromBudget(budget: ApiCreditBudget): BudgetDraft {
  return {
    id: budget.id,
    label: budget.label,
    matchKey: budget.matchKey,
    customMatch: budget.customMatch ?? "",
    creditPoolUsd: String(budget.creditPoolUsd),
    spendCapUsd: budget.spendCapUsd === null ? "" : String(budget.spendCapUsd),
    cycleMode: budget.cycleMode,
    resetDay: String(budget.resetDay ?? 1),
    anchorBalanceUsd:
      budget.anchorBalanceUsd !== null && budget.anchorBalanceUsd !== undefined
        ? String(budget.anchorBalanceUsd)
        : "",
    anchorDate: budget.anchorDate ?? toLocalYmd(),
    consoleUrl: budget.consoleUrl ?? "",
  };
}

function emptyDraft(): BudgetDraft {
  return {
    id: null,
    label: "",
    matchKey: "custom",
    customMatch: "",
    creditPoolUsd: "50",
    spendCapUsd: "",
    cycleMode: "calendar-month",
    resetDay: "1",
    anchorBalanceUsd: "",
    anchorDate: toLocalYmd(),
    consoleUrl: "",
  };
}

function parseOptionalNonNegative(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

function BudgetEditorForm({
  initialDraft,
  isNew,
  onSave,
  onCancel,
  onDelete,
}: {
  readonly initialDraft: BudgetDraft;
  readonly isNew: boolean;
  readonly onSave: (budget: ApiCreditBudget) => void;
  readonly onCancel: () => void;
  readonly onDelete?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [draft, setDraft] = useState<BudgetDraft>(initialDraft);

  const parsedPool = parseOptionalNonNegative(draft.creditPoolUsd);
  const canSave =
    draft.label.trim().length > 0 &&
    parsedPool !== null &&
    (draft.matchKey !== "custom" || draft.customMatch.trim().length > 0);

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSave || parsedPool === null) return;

    const spendCapUsd = parseOptionalNonNegative(draft.spendCapUsd);
    const anchorBalanceUsd = parseOptionalNonNegative(draft.anchorBalanceUsd);
    const resetDayNum = Number.parseInt(draft.resetDay, 10);
    const resetDay =
      draft.cycleMode === "monthly-day"
        ? Math.min(28, Math.max(1, Number.isFinite(resetDayNum) ? resetDayNum : 1))
        : undefined;
    const trimmedAnchorDate = draft.anchorDate.trim() || toLocalYmd();
    const consoleUrl = sanitizeConsoleUrl(draft.consoleUrl);

    const budget: ApiCreditBudget = {
      id: draft.id ?? createBudgetId(draft.label),
      label: draft.label.trim(),
      matchKey: draft.matchKey,
      ...(draft.matchKey === "custom" ? { customMatch: draft.customMatch.trim() } : {}),
      creditPoolUsd: parsedPool,
      spendCapUsd,
      cycleMode: draft.cycleMode,
      ...(resetDay !== undefined ? { resetDay } : {}),
      anchorBalanceUsd: anchorBalanceUsd !== null ? anchorBalanceUsd : null,
      anchorDate: anchorBalanceUsd !== null ? trimmedAnchorDate : null,
      ...(consoleUrl !== undefined ? { consoleUrl } : {}),
    };
    onSave(budget);
  };

  const matchOption = MATCH_KEY_OPTIONS.find((option) => option.value === draft.matchKey);
  const matchLabel = matchOption ? m(matchOption.label) : draft.matchKey;
  const cycleOption = CYCLE_MODE_OPTIONS.find((option) => option.value === draft.cycleMode);
  const cycleLabel = cycleOption ? m(cycleOption.label) : draft.cycleMode;

  return (
    <form
      onSubmit={handleSubmit}
      className="flex flex-col gap-3 rounded-lg border border-border bg-background/70 p-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          {isNew ? (
            <T>Add API Credit Budget</T>
          ) : (
            <T>
              Edit <Var>{initialDraft.label}</Var>
            </T>
          )}
        </span>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Cancel editing`}
          onClick={onCancel}
        >
          <XIcon aria-hidden />
        </Button>
      </div>

      <div className="grid gap-2.5 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
          <span>
            <T>Label</T>
          </span>
          <Input
            size="compact"
            placeholder={gt`e.g. ${{ example: "Google Gemini API" }}`}
            value={draft.label}
            onChange={(event) => setDraft((prev) => ({ ...prev, label: event.target.value }))}
            required
          />
        </label>

        <div className="flex flex-col gap-1 text-2xs text-muted-foreground">
          <span>
            <T>API Route Matcher</T>
          </span>
          <Select
            value={draft.matchKey}
            onValueChange={(value) => {
              if (
                value === "google" ||
                value === "openai" ||
                value === "anthropic" ||
                value === "openrouter" ||
                value === "custom"
              ) {
                setDraft((prev) => ({ ...prev, matchKey: value }));
              }
            }}
          >
            <SelectTrigger size="compact" aria-label={gt`API Route Matcher`}>
              <SelectValue>{matchLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="start">
              {MATCH_KEY_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {m(option.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>

        {draft.matchKey === "custom" ? (
          <label className="flex flex-col gap-1 text-2xs text-muted-foreground sm:col-span-2">
            <span>
              <T>Custom match (comma-separated route, provider, or model substrings)</T>
            </span>
            <Input
              size="compact"
              placeholder={gt`e.g. ${{ example: "vertex, deepseek" }}`}
              value={draft.customMatch}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, customMatch: event.target.value }))
              }
              required
            />
          </label>
        ) : null}

        <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
          <span>
            <T>Credit Pool (USD)</T>
          </span>
          <Input
            size="compact"
            font="mono"
            type="number"
            min="0"
            step="0.01"
            placeholder="100"
            value={draft.creditPoolUsd}
            onChange={(event) =>
              setDraft((prev) => ({ ...prev, creditPoolUsd: event.target.value }))
            }
            required
          />
        </label>

        <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
          <span>
            <T>Spend Cap (USD, optional)</T>
          </span>
          <Input
            size="compact"
            font="mono"
            type="number"
            min="0"
            step="0.01"
            placeholder={gt`No hard cap`}
            value={draft.spendCapUsd}
            onChange={(event) => setDraft((prev) => ({ ...prev, spendCapUsd: event.target.value }))}
          />
        </label>

        <div className="flex flex-col gap-1 text-2xs text-muted-foreground">
          <span>
            <T>Billing Cycle</T>
          </span>
          <Select
            value={draft.cycleMode}
            onValueChange={(value) => {
              if (
                value === "calendar-month" ||
                value === "monthly-day" ||
                value === "rolling-pool"
              ) {
                setDraft((prev) => ({ ...prev, cycleMode: value }));
              }
            }}
          >
            <SelectTrigger size="compact" aria-label={gt`Billing Cycle`}>
              <SelectValue>{cycleLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="start">
              {CYCLE_MODE_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {m(option.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>

        {draft.cycleMode === "monthly-day" ? (
          <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
            <span>
              <T>Reset Day of Month (1–28)</T>
            </span>
            <Input
              size="compact"
              font="mono"
              type="number"
              min="1"
              max="28"
              step="1"
              value={draft.resetDay}
              onChange={(event) => setDraft((prev) => ({ ...prev, resetDay: event.target.value }))}
            />
          </label>
        ) : (
          <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
            <span>
              <T>Billing Console URL (optional)</T>
            </span>
            <Input
              size="compact"
              type="url"
              placeholder="https://..."
              value={draft.consoleUrl}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, consoleUrl: event.target.value }))
              }
            />
          </label>
        )}

        {draft.cycleMode === "monthly-day" ? (
          <label className="flex flex-col gap-1 text-2xs text-muted-foreground sm:col-span-2">
            <span>
              <T>Billing Console URL (optional)</T>
            </span>
            <Input
              size="compact"
              type="url"
              placeholder="https://..."
              value={draft.consoleUrl}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, consoleUrl: event.target.value }))
              }
            />
          </label>
        ) : null}
      </div>

      {/* Optional manual console balance anchor */}
      <div className="flex flex-col gap-2 rounded-md border border-border/60 bg-muted/25 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-2xs font-medium text-foreground">
            <T>Balance as of today (optional console anchor)</T>
          </span>
          {draft.anchorBalanceUsd.trim() !== "" ? (
            <Button
              type="button"
              size="micro"
              variant="ghost-muted"
              onClick={() => setDraft((prev) => ({ ...prev, anchorBalanceUsd: "" }))}
            >
              <T>Clear anchor</T>
            </Button>
          ) : null}
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
            <span>
              <T>Remaining Balance (USD)</T>
            </span>
            <Input
              size="compact"
              font="mono"
              type="number"
              min="0"
              step="0.01"
              placeholder={gt`Leave blank to use cycle pool`}
              value={draft.anchorBalanceUsd}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, anchorBalanceUsd: event.target.value }))
              }
            />
          </label>
          <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
            <span>
              <T>As of Date</T>
            </span>
            <Input
              size="compact"
              font="mono"
              type="date"
              value={draft.anchorDate}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, anchorDate: event.target.value }))
              }
            />
          </label>
        </div>
        <p className="text-3xs leading-relaxed text-muted-foreground">
          <T>
            When set, <Var>T3</Var> subtracts only fleet-scanned API spend on or after this date
            from your anchored console balance.
          </T>
        </p>
      </div>

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <div>
          {!isNew && onDelete ? (
            <Button type="button" size="xs" variant="ghost-destructive" onClick={onDelete}>
              <Trash2Icon aria-hidden />
              <T>Delete</T>
            </Button>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          <Button type="button" size="xs" variant="ghost" onClick={onCancel}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" size="xs" variant="default" disabled={!canSave}>
            <CheckIcon aria-hidden />
            <T>Save</T>
          </Button>
        </div>
      </div>
    </form>
  );
}

function BudgetCard({
  evaluation,
  editing,
  onStartEdit,
  onSave,
  onCancelEdit,
  onDelete,
}: {
  readonly evaluation: ApiCreditBudgetEvaluation;
  readonly editing: boolean;
  readonly onStartEdit: () => void;
  readonly onSave: (budget: ApiCreditBudget) => void;
  readonly onCancelEdit: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { budget, cycle } = evaluation;

  if (editing) {
    return (
      <BudgetEditorForm
        initialDraft={draftFromBudget(budget)}
        isNew={false}
        onSave={onSave}
        onCancel={onCancelEdit}
        onDelete={onDelete}
      />
    );
  }

  const barWidth = Math.min(100, Math.max(0, evaluation.utilizationPct));
  const paceLeft =
    cycle.cycleElapsedFraction !== null
      ? Math.min(100, Math.max(0, cycle.cycleElapsedFraction * 100))
      : null;
  const hasDistinctCap = budget.spendCapUsd !== null && budget.spendCapUsd !== budget.creditPoolUsd;
  const limitLabel =
    budget.spendCapUsd !== null && budget.spendCapUsd > 0
      ? gt`${{ amount: formatUsd(budget.spendCapUsd) }} cap`
      : gt`${{ amount: formatUsd(budget.creditPoolUsd) }} pool`;

  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-border/70 bg-background/45 px-3.5 py-3">
      {/* Row 1: Title, matcher chip, console link, edit button */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{budget.label}</span>
          <span className="hidden shrink-0 rounded bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground sm:inline">
            {describeBudgetMatcher(budget, m)}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {budget.consoleUrl ? (
            <a
              href={budget.consoleUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={gt`Open ${{ label: budget.label }} billing console`}
              className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <ArrowUpRightIcon aria-hidden className="size-3.5" />
            </a>
          ) : null}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Edit ${{ label: budget.label }} budget`}
            onClick={onStartEdit}
          >
            <PencilIcon aria-hidden />
          </Button>
        </div>
      </div>

      {/* Row 2: Spent vs Cap/Pool + Utilization % */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs tabular-nums">
        <span className="text-muted-foreground">
          <span className="font-medium text-foreground">{formatUsd(evaluation.spentUsd)}</span> /{" "}
          {limitLabel}
          {hasDistinctCap ? (
            <span className="text-2xs text-muted-foreground">
              {" "}
              ·{" "}
              <T>
                <Var>{formatUsd(budget.creditPoolUsd)}</Var> pool
              </T>
            </span>
          ) : null}
        </span>
        <span className={cn("font-medium", paceTextClass(evaluation.paceStatus))}>
          {evaluation.paceStatus === "over" ? (
            <T>Limit reached</T>
          ) : (
            `${Math.round(evaluation.utilizationPct)}%`
          )}
        </span>
      </div>

      {/* Row 3: Progress bar + cycle pace marker */}
      <div className="relative h-2 w-full overflow-hidden rounded-full bg-muted">
        {barWidth > 0 ? (
          <div
            className={cn(
              "absolute inset-y-0 left-0 rounded-full",
              paceBarClass(evaluation.paceStatus),
            )}
            style={{ width: `${Math.max(2, barWidth)}%` }}
          />
        ) : null}
        {paceLeft !== null ? (
          <span
            aria-hidden
            className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-foreground/65"
            style={{ left: `${paceLeft}%` }}
          />
        ) : null}
      </div>

      {/* Row 4: Remaining estimate + cap headroom + reset countdown */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-2xs text-muted-foreground tabular-nums">
        <span>
          <T>
            Est.{" "}
            <span className="font-medium text-foreground">
              ~<Var>{formatUsd(evaluation.remainingPoolUsd)}</Var>
            </span>{" "}
            remaining
          </T>
          {hasDistinctCap && evaluation.capHeadroomUsd !== null ? (
            <span>
              {" "}
              ·{" "}
              {evaluation.capHeadroomUsd >= 0 ? (
                <T>
                  <Var>{formatUsd(evaluation.capHeadroomUsd)}</Var> cap headroom
                </T>
              ) : (
                <T>
                  <Var>{formatUsd(Math.abs(evaluation.capHeadroomUsd))}</Var> over cap
                </T>
              )}
            </span>
          ) : null}
        </span>
        <span>{formatResetCountdown(cycle.daysRemaining, budget.cycleMode, m)}</span>
      </div>

      {/* Row 5: Subtle sync/coverage hints when relevant */}
      {evaluation.anchorActive || evaluation.anchorStale || evaluation.partialWindowCoverage ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-t border-border/40 pt-1.5 text-3xs text-muted-foreground">
          {evaluation.anchorActive && budget.anchorDate ? (
            <span>
              <T>
                Anchored <Var>{formatUsd(budget.anchorBalanceUsd ?? 0)}</Var> on{" "}
                <Var>{formatDayShort(budget.anchorDate)}</Var>
              </T>
            </span>
          ) : null}
          {evaluation.anchorStale && budget.anchorDate ? (
            <span>
              <T>
                Prior anchor (<Var>{formatDayShort(budget.anchorDate)}</Var>) superseded by cycle
                reset
              </T>
            </span>
          ) : null}
          {evaluation.partialWindowCoverage && evaluation.windowSinceDay ? (
            <span>
              <T>
                Scanned since <Var>{formatDayShort(evaluation.windowSinceDay)}</Var> (select 30d/All
                for full cycle)
              </T>
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function ApiCreditBudgetsSection({
  models,
  loadingProviders,
}: {
  readonly models: readonly ModelTotals[];
  readonly loadingProviders: ReadonlySet<UsageProviderKind>;
}) {
  const gt = useGT();
  const budgets = useAtomValue(apiCreditBudgetsAtom);
  // Already mounted by UsagePage; re-evaluates cleanly when connected environments settle.
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [expanded, setExpanded] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const evaluations =
    presentations.size >= 0 && loadingProviders.size >= 0
      ? evaluateApiCreditBudgets(budgets, { fallbackModels: models })
      : [];

  const totalSpent = evaluations.reduce((sum, item) => sum + item.spentUsd, 0);
  const totalRemaining = evaluations.reduce((sum, item) => sum + item.remainingPoolUsd, 0);

  return (
    <section
      aria-label={gt`API Credit Budgets`}
      className="mt-6 rounded-lg border border-border bg-card/40"
    >
      <div className="flex items-center justify-between gap-3 px-4 py-2.5">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-0.5 text-left"
        >
          <WalletIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="text-sm font-medium text-foreground">
            <T>API Credit Budgets</T>
          </span>
          <span className="hidden truncate text-xs text-muted-foreground sm:inline">
            · <T>Fleet-tracked API spend</T>
          </span>
          {evaluations.length > 0 ? (
            <span className="hidden truncate text-xs text-muted-foreground tabular-nums md:inline">
              ·{" "}
              <T>
                <Var>{formatUsd(totalSpent)}</Var> spent · ~<Var>{formatUsd(totalRemaining)}</Var>{" "}
                left
              </T>
            </span>
          ) : null}
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => {
              setExpanded(true);
              setEditingId(null);
              setAdding((prev) => !prev);
            }}
          >
            <PlusIcon aria-hidden />
            <T>Add</T>
          </Button>
          <button
            type="button"
            aria-label={expanded ? gt`Collapse API Credit Budgets` : gt`Expand API Credit Budgets`}
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            <ChevronDownIcon
              aria-hidden
              className={cn("size-4 transition-transform", expanded && "rotate-180")}
            />
          </button>
        </div>
      </div>

      {expanded ? (
        <div className="flex flex-col gap-3 border-t border-border/70 px-4 py-4">
          {adding ? (
            <BudgetEditorForm
              initialDraft={emptyDraft()}
              isNew
              onSave={(budget) => {
                upsertApiCreditBudget(budget);
                setAdding(false);
              }}
              onCancel={() => setAdding(false)}
            />
          ) : null}

          {evaluations.length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border/60 px-3.5 py-3 text-xs text-muted-foreground">
              <span>
                <T>No API credit budgets configured.</T>
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  resetApiCreditBudgets();
                  setEditingId(null);
                  setAdding(false);
                }}
              >
                <RotateCcwIcon aria-hidden />
                <T>Restore defaults</T>
              </Button>
            </div>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {evaluations.map((evaluation) => (
                <BudgetCard
                  key={evaluation.budget.id}
                  evaluation={evaluation}
                  editing={editingId === evaluation.budget.id}
                  onStartEdit={() => {
                    setAdding(false);
                    setEditingId(evaluation.budget.id);
                  }}
                  onSave={(nextBudget) => {
                    upsertApiCreditBudget(nextBudget);
                    setEditingId(null);
                  }}
                  onCancelEdit={() => setEditingId(null)}
                  onDelete={() => {
                    removeApiCreditBudget(evaluation.budget.id);
                    setEditingId(null);
                  }}
                />
              ))}
            </div>
          )}

          {evaluations.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-3xs text-muted-foreground">
              <span>
                <T>
                  Excludes subscription harnesses (<Var>Antigravity</Var>, <Var>Codex CLI</Var>,{" "}
                  <Var>Claude Code</Var>) to prevent double-counting.
                </T>
              </span>
              <button
                type="button"
                onClick={() => {
                  resetApiCreditBudgets();
                  setEditingId(null);
                  setAdding(false);
                }}
                className="inline-flex cursor-pointer items-center gap-1 text-muted-foreground transition-colors hover:text-foreground"
              >
                <RotateCcwIcon aria-hidden className="size-3" />
                <T>Reset defaults</T>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/**
 * Compact 2-column API Credit Budgets strip for the `Cmd+Shift+A` Command Center.
 * Strictly zero-RPC and zero-polling: reads only cached usage already in `appAtomRegistry`.
 */
export function CompactApiCreditBudgets({
  onNavigateUsage,
}: {
  readonly onNavigateUsage?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const budgets = useAtomValue(apiCreditBudgetsAtom);
  if (budgets.length === 0) return null;

  const evaluations = evaluateApiCreditBudgets(budgets);
  const anyScanned = evaluations.some((item) => item.hasUsageData);

  return (
    <div className="flex flex-col gap-2 pt-1">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-3xs font-medium tracking-wide text-muted-foreground uppercase">
          <WalletIcon aria-hidden className="size-3" />
          <T>API Credit Budgets</T>
          <span className="font-normal tracking-normal normal-case opacity-80">
            · {anyScanned ? <T>Fleet-tracked API spend</T> : <T>Cached on Usage visit</T>}
          </span>
        </span>
        {onNavigateUsage ? (
          <button
            type="button"
            onClick={onNavigateUsage}
            className="inline-flex cursor-pointer items-center gap-0.5 text-3xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            <T>Usage</T>
            <ArrowUpRightIcon aria-hidden className="size-3" />
          </button>
        ) : null}
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        {evaluations.map((evaluation) => {
          const { budget, cycle } = evaluation;
          const hasDataOrAnchor = evaluation.hasUsageData || evaluation.anchorActive;
          const barWidth = hasDataOrAnchor
            ? Math.min(100, Math.max(0, evaluation.utilizationPct))
            : 0;
          const paceLeft =
            cycle.cycleElapsedFraction !== null
              ? Math.min(100, Math.max(0, cycle.cycleElapsedFraction * 100))
              : null;
          const limitAmount =
            budget.spendCapUsd !== null && budget.spendCapUsd > 0
              ? gt`${{ amount: formatUsd(budget.spendCapUsd) }} cap`
              : gt`${{ amount: formatUsd(budget.creditPoolUsd) }} pool`;

          return (
            <div
              key={budget.id}
              className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/20 px-3 py-2.5"
            >
              <div className="flex items-center gap-1.5">
                <span className="min-w-0 truncate text-xs font-medium text-foreground">
                  {budget.label}
                </span>
                <span className="ms-auto flex shrink-0 items-center gap-1.5 text-3xs text-muted-foreground tabular-nums">
                  <span>{formatCompactReset(cycle.daysRemaining, budget.cycleMode, m)}</span>
                  {budget.consoleUrl ? (
                    <a
                      href={budget.consoleUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={gt`Open ${{ label: budget.label }} billing console`}
                      className="inline-flex items-center text-muted-foreground transition-colors hover:text-foreground"
                    >
                      <ArrowUpRightIcon aria-hidden className="size-3" />
                    </a>
                  ) : null}
                </span>
              </div>

              <div className="flex items-baseline justify-between gap-2 text-2xs tabular-nums">
                {hasDataOrAnchor ? (
                  <>
                    <span className="min-w-0 truncate text-muted-foreground">
                      <span className="font-medium text-foreground">
                        {formatUsd(evaluation.spentUsd)}
                      </span>{" "}
                      / {limitAmount}
                    </span>
                    <span
                      className={cn("shrink-0 font-medium", paceTextClass(evaluation.paceStatus))}
                    >
                      <T>
                        ~<Var>{formatUsd(evaluation.remainingPoolUsd)}</Var> left
                      </T>
                    </span>
                  </>
                ) : (
                  <>
                    <span className="min-w-0 truncate text-muted-foreground">{limitAmount}</span>
                    {onNavigateUsage ? (
                      <button
                        type="button"
                        onClick={onNavigateUsage}
                        className="shrink-0 cursor-pointer font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                      >
                        <T>Open Usage to scan</T>
                      </button>
                    ) : (
                      <span className="shrink-0 text-muted-foreground">
                        <T>Not yet scanned</T>
                      </span>
                    )}
                  </>
                )}
              </div>

              <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted">
                {barWidth > 0 ? (
                  <div
                    className={cn(
                      "absolute inset-y-0 left-0 rounded-full",
                      paceBarClass(evaluation.paceStatus),
                    )}
                    style={{ width: `${Math.max(2, barWidth)}%` }}
                  />
                ) : null}
                {paceLeft !== null ? (
                  <span
                    aria-hidden
                    className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-foreground/75"
                    style={{ left: `${paceLeft}%` }}
                  />
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
