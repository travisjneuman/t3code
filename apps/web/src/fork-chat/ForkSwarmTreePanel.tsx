/**
 * Live `20 / d2` Swarm Tree Inspector with 1-click "Stop Stalled" and
 * "Stop Subtree" controls. Zero continuous animations; React Compiler compliant.
 *
 * Fork add-on: serve-efficiency.
 *
 * @module ForkSwarmTreePanel
 */
import {
  collectSubtreeThreadIds,
  formatCompactTokenCount,
  selectSwarmTree,
  type SwarmLeadNode,
  type SwarmLeafNode,
  type SwarmNodeBase,
  type SwarmNodeStatus,
  type SwarmParentNode,
  type SwarmThreadNodeInput,
  type SwarmTreeSelection,
} from "@t3tools/client-runtime/fork-fleet-selectors";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDotIcon,
  ClockIcon,
  GitBranchIcon,
  LayersIcon,
  OctagonXIcon,
  XCircleIcon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { ScrollArea } from "../components/ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import type { MessageResolver } from "../i18n/messages";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

export interface ForkSwarmTreePanelProps {
  /** Active thread shells or lightweight swarm thread summaries. */
  readonly threads?: ReadonlyArray<SwarmThreadNodeInput> | undefined;
  /** Optional precomputed tree from `selectSwarmTree`. */
  readonly tree?: SwarmTreeSelection | null | undefined;
  readonly rootThreadId?: ThreadId | null | undefined;
  readonly nowMs?: number | undefined;
  readonly stallThresholdMs?: number | undefined;
  readonly onSelectThread?:
    | ((ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }) => void)
    | undefined;
  /** Invoked by 1-click "Stop Stalled" or per-node "Stop Subtree" actions. */
  readonly onStopThreads?:
    | ((threadIds: ReadonlyArray<ThreadId>, scope: "stalled" | "subtree") => void | Promise<void>)
    | undefined;
  readonly stopDisabled?: boolean | undefined;
  readonly className?: string | undefined;
}

function statusBadgeVariant(status: SwarmNodeStatus) {
  switch (status) {
    case "stalled":
      return "error" as const;
    case "waiting":
      return "warning" as const;
    case "running":
      return "info" as const;
    case "completed":
      return "success" as const;
    case "failed":
      return "destructive" as const;
    case "idle":
      return "secondary" as const;
  }
}

function statusLabel(status: SwarmNodeStatus, m: MessageResolver): string {
  switch (status) {
    case "stalled":
      return m(msg("Stalled"));
    case "waiting":
      return m(msg("Waiting"));
    case "running":
      return m(msg("Live"));
    case "completed":
      return m(msg("Done"));
    case "failed":
      return m(msg("Failed"));
    case "idle":
      return m(msg("Idle"));
  }
}

function StatusIcon({ status }: { readonly status: SwarmNodeStatus }) {
  switch (status) {
    case "stalled":
      return <AlertTriangleIcon aria-hidden="true" className="size-3.5 text-destructive" />;
    case "waiting":
      return <ClockIcon aria-hidden="true" className="size-3.5 text-warning-foreground" />;
    case "running":
      return <CircleDotIcon aria-hidden="true" className="size-3.5 text-info-foreground" />;
    case "completed":
      return <CheckCircle2Icon aria-hidden="true" className="size-3.5 text-success-foreground" />;
    case "failed":
      return <XCircleIcon aria-hidden="true" className="size-3.5 text-destructive" />;
    case "idle":
      return <CircleDotIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />;
  }
}

function NodeMetaSummary({
  node,
  tokenCount,
  m,
}: {
  readonly node: SwarmNodeBase;
  readonly tokenCount: number;
  readonly m: MessageResolver;
}) {
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {node.hostLabel ? (
        <span className="max-w-20 truncate text-2xs text-muted-foreground">
          <bdi>{node.hostLabel}</bdi>
        </span>
      ) : null}
      {tokenCount > 0 ? (
        <span dir="ltr" className="font-mono text-2xs text-muted-foreground tabular-nums">
          {formatCompactTokenCount(tokenCount)}
        </span>
      ) : null}
      <Badge size="sm" variant={statusBadgeVariant(node.status)}>
        {statusLabel(node.status, m)}
      </Badge>
    </div>
  );
}

/** Live `20 / d2` swarm tree inspector panel with 1-click Stop Stalled & Stop Subtree controls. */
export function ForkSwarmTreePanel({
  threads,
  tree: precomputedTree,
  rootThreadId,
  nowMs,
  stallThresholdMs,
  onSelectThread,
  onStopThreads,
  stopDisabled = false,
  className,
}: ForkSwarmTreePanelProps) {
  const gt = useGT();
  const m = useMessages();
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<ThreadId>>(() => new Set());
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const tree =
    precomputedTree ??
    selectSwarmTree(threads ?? [], {
      rootThreadId,
      nowMs,
      stallThresholdMs,
    });

  const toggleCollapsed = (id: ThreadId) => {
    setCollapsedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const runStop = async (
    key: string,
    ids: ReadonlyArray<ThreadId>,
    scope: "stalled" | "subtree",
  ) => {
    if (stopDisabled || onStopThreads === undefined || ids.length === 0 || busyKey !== null) {
      return;
    }
    setBusyKey(key);
    await Promise.resolve(onStopThreads(ids, scope)).catch(() => undefined);
    setBusyKey(null);
  };

  const canStopStalled =
    !stopDisabled &&
    onStopThreads !== undefined &&
    tree.stalledThreadIds.length > 0 &&
    busyKey === null;

  const renderStopSubtreeButton = (
    node: SwarmParentNode | SwarmLeadNode | SwarmLeafNode,
    stopIds: ReadonlyArray<ThreadId>,
  ) => {
    if (onStopThreads === undefined || stopIds.length === 0) return null;
    const key = `subtree:${node.id}`;
    const isThisBusy = busyKey === key;
    const label =
      node.depth === 2 ? gt`Stop worker` : gt`Stop subtree (${{ count: stopIds.length }})`;

    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="micro"
              variant="ghost-destructive"
              disabled={stopDisabled || busyKey !== null}
              aria-label={label}
              onClick={() => {
                void runStop(key, stopIds, "subtree");
              }}
            >
              <OctagonXIcon aria-hidden="true" />
              {isThisBusy ? <T>Stopping…</T> : node.depth === 2 ? <T>Stop</T> : <T>Stop Subtree</T>}
            </Button>
          }
        />
        <TooltipPopup side="top">{label}</TooltipPopup>
      </Tooltip>
    );
  };

  const renderTitleButton = (node: SwarmNodeBase, depthBadge?: string) => {
    const titleContent = (
      <span dir={textDirection(node.title)} className="truncate font-medium text-foreground">
        {node.title}
      </span>
    );

    return (
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <StatusIcon status={node.status} />
        {depthBadge ? (
          <Badge size="sm" variant="outline">
            <span className="font-mono">{depthBadge}</span>
          </Badge>
        ) : null}
        {onSelectThread ? (
          <button
            type="button"
            className="min-w-0 flex-1 truncate rounded-sm text-start hover:underline focus-visible:outline-2 focus-visible:outline-ring"
            onClick={() => {
              onSelectThread({ environmentId: node.environmentId, threadId: node.id });
            }}
          >
            {titleContent}
          </button>
        ) : (
          <div className="min-w-0 flex-1 truncate">{titleContent}</div>
        )}
      </div>
    );
  };

  return (
    <section
      data-slot="fork-swarm-tree-panel"
      aria-label={gt`Swarm tree inspector`}
      className={cn(
        "flex flex-col rounded-xl border border-border/70 bg-card/80 text-xs",
        className,
      )}
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <GitBranchIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="font-semibold text-foreground">
            <T>Swarm Tree</T>
          </span>
          <Badge
            size="sm"
            variant={tree.atCapacity ? "warning" : tree.liveCount > 0 ? "info" : "secondary"}
          >
            <span dir="ltr" className="font-mono tabular-nums">
              {tree.liveCount}/{tree.maxLiveWorkers} · d{tree.maxDepth}
            </span>
          </Badge>
          {tree.stalledCount > 0 ? (
            <Badge size="sm" variant="error">
              <span className="tabular-nums">
                <T>
                  <Var>{tree.stalledCount}</Var> stalled
                </T>
              </span>
            </Badge>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          {tree.batchTokenTotal > 0 ? (
            <span dir="ltr" className="font-mono text-2xs text-muted-foreground tabular-nums">
              {formatCompactTokenCount(tree.batchTokenTotal)}
            </span>
          ) : null}
          {onStopThreads !== undefined ? (
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={!canStopStalled}
              onClick={() => {
                void runStop("stalled", tree.stalledThreadIds, "stalled");
              }}
            >
              <OctagonXIcon aria-hidden="true" />
              {busyKey === "stalled" ? <T>Stopping stalled…</T> : <T>Stop Stalled</T>}
            </Button>
          ) : null}
        </div>
      </header>

      {tree.roots.length === 0 ? (
        <div className="flex items-center gap-2 px-3 py-4 text-muted-foreground">
          <LayersIcon aria-hidden="true" className="size-4 shrink-0 opacity-70" />
          <span>
            <T>No active swarm trees in this workspace.</T>
          </span>
        </div>
      ) : (
        <ScrollArea scrollFade className="max-h-96">
          <div className="divide-y divide-border/50 p-2">
            {tree.roots.map((root) => {
              const rootCollapsed = collapsedIds.has(root.id);
              const rootStopIds = collectSubtreeThreadIds(root, true);

              return (
                <div key={root.id} className="py-1.5 first:pt-0 last:pb-0">
                  <div className="flex items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-accent/40">
                    <Button
                      size="icon-tiny"
                      variant="ghost-muted"
                      aria-expanded={!rootCollapsed}
                      aria-label={rootCollapsed ? gt`Expand parent tree` : gt`Collapse parent tree`}
                      disabled={root.leads.length === 0}
                      onClick={() => toggleCollapsed(root.id)}
                    >
                      {rootCollapsed ? (
                        <ChevronRightIcon aria-hidden="true" />
                      ) : (
                        <ChevronDownIcon aria-hidden="true" />
                      )}
                    </Button>

                    {renderTitleButton(root, "P")}
                    <NodeMetaSummary node={root} tokenCount={root.subtreeTokens} m={m} />
                    {renderStopSubtreeButton(root, rootStopIds)}
                  </div>

                  {!rootCollapsed && root.leads.length > 0 ? (
                    <div className="ms-3 mt-1 space-y-1 border-s border-border/60 ps-2">
                      {root.leads.map((lead) => {
                        const leadCollapsed = collapsedIds.has(lead.id);
                        const leadStopIds = collectSubtreeThreadIds(lead, true);

                        return (
                          <div key={lead.id} className="space-y-1">
                            <div className="flex items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-accent/40">
                              <Button
                                size="icon-tiny"
                                variant="ghost-muted"
                                aria-expanded={!leadCollapsed}
                                aria-label={
                                  leadCollapsed
                                    ? gt`Expand lead workers`
                                    : gt`Collapse lead workers`
                                }
                                disabled={lead.leaves.length === 0}
                                onClick={() => toggleCollapsed(lead.id)}
                              >
                                {leadCollapsed ? (
                                  <ChevronRightIcon aria-hidden="true" />
                                ) : (
                                  <ChevronDownIcon aria-hidden="true" />
                                )}
                              </Button>

                              {renderTitleButton(lead, "d1")}
                              <NodeMetaSummary node={lead} tokenCount={lead.subtreeTokens} m={m} />
                              {renderStopSubtreeButton(lead, leadStopIds)}
                            </div>

                            {!leadCollapsed && lead.leaves.length > 0 ? (
                              <div className="ms-3 space-y-0.5 border-s border-border/50 ps-2">
                                {lead.leaves.map((leaf) => {
                                  const leafStopIds = collectSubtreeThreadIds(leaf, true);
                                  return (
                                    <div
                                      key={leaf.id}
                                      className="flex items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-accent/40"
                                    >
                                      {renderTitleButton(leaf, "d2")}
                                      {leaf.overflowChildCount > 0 ? (
                                        <Badge size="sm" variant="outline">
                                          <span className="tabular-nums">
                                            +{leaf.overflowChildCount}
                                          </span>
                                        </Badge>
                                      ) : null}
                                      <NodeMetaSummary
                                        node={leaf}
                                        tokenCount={leaf.subtreeTokens}
                                        m={m}
                                      />
                                      {renderStopSubtreeButton(leaf, leafStopIds)}
                                    </div>
                                  );
                                })}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </ScrollArea>
      )}
    </section>
  );
}
