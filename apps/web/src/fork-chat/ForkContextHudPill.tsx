/**
 * Compact composer Context HUD pill (`118k · 91%⚡ · +6k/t`) with a 1-click
 * 150K rollover trigger. Zero continuous animations; React Compiler compliant.
 *
 * Fork add-on: serve-efficiency.
 *
 * @module ForkContextHudPill
 */
import {
  formatCompactTokenCount,
  formatContextHudLabel,
  selectContextHudMetrics,
  type ContextHudMetrics,
  type ContextHudUsageInput,
} from "@t3tools/client-runtime/fork-fleet-selectors";
import { T, useGT, Var } from "gt-react";
import { AlertTriangleIcon, GaugeIcon, RefreshCwIcon, ZapIcon } from "lucide-react";
import { useState } from "react";

import { ComposerControl } from "../components/chat/ComposerControl";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { cn } from "~/lib/utils";

export interface ForkContextHudPillProps {
  /** Raw token/cache usage snapshot. Ignored when `metrics` is supplied directly. */
  readonly usage?: ContextHudUsageInput | null | undefined;
  /** Optional precomputed metrics from `selectContextHudMetrics`. */
  readonly metrics?: ContextHudMetrics | null | undefined;
  /** Invoked on 1-click 150K rollover. */
  readonly onRollover?: (() => void | Promise<void>) | undefined;
  readonly rolloverPending?: boolean | undefined;
  readonly rolloverDisabled?: boolean | undefined;
  readonly rolloverDisabledReason?: string | null | undefined;
  readonly className?: string | undefined;
}

/** Compact composer Context HUD pill with popover breakdown and 1-click 150K rollover. */
export function ForkContextHudPill({
  usage,
  metrics: precomputedMetrics,
  onRollover,
  rolloverPending = false,
  rolloverDisabled = false,
  rolloverDisabledReason = null,
  className,
}: ForkContextHudPillProps) {
  const gt = useGT();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const metrics = precomputedMetrics ?? selectContextHudMetrics(usage);
  if (metrics.totalTokens <= 0 && metrics.cacheHitPct <= 0 && metrics.velocityPerTurn <= 0) {
    return null;
  }

  const compactLabel = formatContextHudLabel(metrics);
  const totalLabel = formatCompactTokenCount(metrics.totalTokens);
  const velocityLabel = formatCompactTokenCount(metrics.velocityPerTurn);
  const thresholdLabel = formatCompactTokenCount(metrics.rolloverThresholdTokens);
  const maxTokensLabel =
    metrics.maxTokens !== null ? formatCompactTokenCount(metrics.maxTokens) : null;
  const isBusy = rolloverPending || submitting;
  const isActionDisabled = isBusy || rolloverDisabled || onRollover === undefined;

  const handleRollover = async () => {
    if (isActionDisabled || onRollover === undefined) return;
    setSubmitting(true);
    setPopoverOpen(false);
    await Promise.resolve(onRollover()).catch(() => undefined);
    setSubmitting(false);
  };

  const rolloverTooltip =
    rolloverDisabledReason ??
    gt`Start a fresh context rollover at ${{ threshold: thresholdLabel }} tokens while carrying the active goal forward.`;

  return (
    <div
      data-slot="fork-context-hud-pill"
      data-needs-rollover={metrics.needsRollover ? "true" : "false"}
      className={cn("inline-flex shrink-0 items-center gap-1", className)}
    >
      <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
        <PopoverTrigger
          render={
            <ComposerControl
              size="xs"
              aria-label={gt`Context usage: ${{ summary: compactLabel }}`}
              className={cn(
                "rounded-full border px-2 font-mono text-2xs tabular-nums",
                metrics.needsRollover
                  ? "border-warning/40 bg-warning/10 text-warning-foreground hover:bg-warning/16"
                  : "border-border/60 bg-background/70 text-foreground/80 hover:border-border",
              )}
            >
              {metrics.needsRollover ? (
                <AlertTriangleIcon aria-hidden="true" className="size-3 text-warning-foreground" />
              ) : (
                <GaugeIcon aria-hidden="true" className="size-3 text-muted-foreground" />
              )}
              <span dir="ltr" className="tabular-nums">
                {compactLabel}
              </span>
            </ComposerControl>
          }
        />

        <PopoverPopup align="end" side="top" className="w-64">
          <div className="space-y-2.5 text-xs">
            <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2">
              <span className="font-medium text-foreground">
                <T>Context HUD</T>
              </span>
              {metrics.needsRollover ? (
                <Badge size="sm" variant="warning">
                  <T>Rollover ready</T>
                </Badge>
              ) : (
                <Badge size="sm" variant="secondary">
                  <T>Nominal</T>
                </Badge>
              )}
            </div>

            <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1.5 text-xs">
              <dt className="text-muted-foreground">
                <T>Active context</T>
              </dt>
              <dd dir="ltr" className="font-mono font-medium text-foreground tabular-nums">
                {maxTokensLabel !== null ? `${totalLabel} / ${maxTokensLabel}` : totalLabel}
              </dd>

              <dt className="inline-flex items-center gap-1 text-muted-foreground">
                <ZapIcon aria-hidden="true" className="size-3 text-muted-foreground" />
                <T>Cache hit rate</T>
              </dt>
              <dd dir="ltr" className="font-mono font-medium text-foreground tabular-nums">
                {metrics.cacheHitPct}%
              </dd>

              <dt className="text-muted-foreground">
                <T>Turn velocity</T>
              </dt>
              <dd dir="ltr" className="font-mono font-medium text-foreground tabular-nums">
                +{velocityLabel}/t
              </dd>

              <dt className="text-muted-foreground">
                <T>Rollover threshold</T>
              </dt>
              <dd dir="ltr" className="font-mono text-muted-foreground tabular-nums">
                {thresholdLabel}
              </dd>
            </dl>

            {onRollover !== undefined ? (
              <div className="border-t border-border/60 pt-2">
                <Button
                  size="xs"
                  variant={metrics.needsRollover ? "warning-outline" : "outline"}
                  className="w-full"
                  disabled={isActionDisabled}
                  onClick={() => {
                    void handleRollover();
                  }}
                >
                  <RefreshCwIcon aria-hidden="true" />
                  {isBusy ? (
                    <T>Rolling over…</T>
                  ) : (
                    <T>
                      Rollover context (<Var>{thresholdLabel}</Var>)
                    </T>
                  )}
                </Button>
                {rolloverDisabledReason ? (
                  <p className="mt-1 text-2xs text-muted-foreground">{rolloverDisabledReason}</p>
                ) : null}
              </div>
            ) : null}
          </div>
        </PopoverPopup>
      </Popover>

      {metrics.needsRollover && onRollover !== undefined ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="xs-pill"
                variant="warning-outline"
                disabled={isActionDisabled}
                onClick={() => {
                  void handleRollover();
                }}
              >
                <RefreshCwIcon aria-hidden="true" />
                {isBusy ? (
                  <T>Rolling over…</T>
                ) : (
                  <T>
                    Rollover <Var>{thresholdLabel}</Var>
                  </T>
                )}
              </Button>
            }
          />
          <TooltipPopup side="top">{rolloverTooltip}</TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
}
