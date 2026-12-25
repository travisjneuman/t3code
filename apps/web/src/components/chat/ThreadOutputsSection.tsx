import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { FileDiffIcon, MinusIcon, PlusIcon } from "lucide-react";
import { memo, useState } from "react";

import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { cn } from "../../lib/utils";
import { useThreadOutputs } from "../../state/sessionInsights";
import { StartTruncatedPath } from "../StartTruncatedPath";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { DiffStatLabel } from "./DiffStatLabel";
import { type OutputFile, sumOutputChanges } from "./sessionInsights.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_AGENT_LINE_CLASS } from "./threadDetailsPanelStyles";
import { useOpenSessionFile } from "./useOpenSessionFile";

const OUTPUTS_INITIAL_COUNT = 8;

// Same dense line as the lineage subagent rows; a row with nothing to open
// keeps the size without the pointer and hover.
const OUTPUT_STATIC_ROW_CLASS =
  "flex h-5 w-full min-w-0 items-center gap-1.5 rounded-md px-2.5 text-left text-3xs text-foreground/80";

/** Files the thread's turns changed, newest first; each opens its diff. Fork add-on. */
export const ThreadOutputsSection = memo(function ThreadOutputsSection(props: {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | undefined;
  readonly onOpenTurnDiff: ((runId: RunId, filePath?: string) => void) | undefined;
}) {
  const outputs = useThreadOutputs(props.threadRef);
  return (
    <ThreadOutputsList
      outputs={outputs}
      workspaceRoot={props.workspaceRoot}
      onOpenTurnDiff={props.onOpenTurnDiff}
      note={null}
    />
  );
});

type OutputsListFile = OutputFile & { readonly runId?: RunId | null };

/**
 * Files an agent reported changing from its own store, which have no T3 turn
 * diff; each opens in the configured editor.
 */
export const SessionOutputsList = memo(function SessionOutputsList(props: {
  readonly environmentId: EnvironmentId;
  readonly outputs: ReadonlyArray<OutputFile>;
  /** The session's folder, for showing and resolving relative paths. */
  readonly cwd: string | undefined;
  readonly note: string | null;
}) {
  const openFile = useOpenSessionFile(props.environmentId, props.cwd);
  return (
    <ThreadOutputsList
      outputs={props.outputs}
      workspaceRoot={props.cwd}
      onOpenTurnDiff={undefined}
      note={props.note}
      onOpenFile={openFile}
    />
  );
});

/**
 * The Outputs section for any list of changed files, with the summed line
 * changes in its header. Rows with a run open that run's diff; the rest open
 * the file when `onOpenFile` is given.
 */
const ThreadOutputsList = memo(function ThreadOutputsList(props: {
  readonly outputs: ReadonlyArray<OutputsListFile>;
  readonly workspaceRoot: string | undefined;
  readonly onOpenTurnDiff: ((runId: RunId, filePath?: string) => void) | undefined;
  /** A caveat under the list, such as an older part of the session not being read. */
  readonly note: string | null;
  readonly onOpenFile?: ((path: string) => void) | undefined;
}) {
  const { outputs } = props;
  const [showAll, setShowAll] = useState(false);
  const changes = sumOutputChanges(outputs);
  if (outputs.length === 0) return null;

  const capped = outputs.length > OUTPUTS_INITIAL_COUNT;
  const visible = showAll ? outputs : outputs.slice(0, OUTPUTS_INITIAL_COUNT);
  return (
    <ThreadDetailsSection
      headingId="thread-details-outputs-heading"
      title={`Outputs · ${outputs.length}`}
      actions={
        changes === null ? undefined : (
          <Tooltip>
            <TooltipTrigger render={<span />}>
              <span className="text-2xs">
                <DiffStatLabel
                  additions={changes.additions}
                  deletions={changes.deletions}
                  layout="inline"
                />
              </span>
            </TooltipTrigger>
            <TooltipPopup>Changes</TooltipPopup>
          </Tooltip>
        )
      }
      data-thread-outputs-panel
    >
      <ul className="m-0 max-h-[13.5rem] list-none overflow-y-auto overscroll-contain p-0">
        {visible.map((output) => (
          <li key={output.path}>
            <OutputRow
              output={output}
              workspaceRoot={props.workspaceRoot}
              onOpenTurnDiff={props.onOpenTurnDiff}
              onOpenFile={props.onOpenFile}
            />
          </li>
        ))}
      </ul>
      {capped ? (
        <button
          type="button"
          aria-expanded={showAll}
          onClick={() => setShowAll((value) => !value)}
          className={cn(
            THREAD_DETAILS_PANEL_AGENT_LINE_CLASS,
            "text-muted-foreground/70 hover:text-foreground/80",
          )}
        >
          {showAll ? (
            <MinusIcon aria-hidden className="size-3 shrink-0" />
          ) : (
            <PlusIcon aria-hidden className="size-3 shrink-0" />
          )}
          {showAll ? "Show fewer" : `Show all ${outputs.length}`}
        </button>
      ) : null}
      {props.note === null ? null : (
        <p className="px-2.5 pt-1 text-2xs text-pretty text-muted-foreground">{props.note}</p>
      )}
    </ThreadDetailsSection>
  );
});

function OutputRow(props: {
  readonly output: OutputsListFile;
  readonly workspaceRoot: string | undefined;
  readonly onOpenTurnDiff: ((runId: RunId, filePath?: string) => void) | undefined;
  readonly onOpenFile: ((path: string) => void) | undefined;
}) {
  const { output, onOpenTurnDiff, onOpenFile } = props;
  const content = (
    <>
      <FileDiffIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      <StartTruncatedPath
        path={formatWorkspaceRelativePath(output.path, props.workspaceRoot)}
        className="flex-1"
      />
      {output.hasStats ? (
        <span className="shrink-0">
          <DiffStatLabel
            additions={output.additions}
            deletions={output.deletions}
            layout="inline"
          />
        </span>
      ) : null}
    </>
  );
  const runId = output.runId ?? null;
  const open =
    runId !== null && onOpenTurnDiff !== undefined
      ? () => onOpenTurnDiff(runId, output.path)
      : onOpenFile !== undefined
        ? () => onOpenFile(output.path)
        : null;
  if (open === null) {
    return <div className={OUTPUT_STATIC_ROW_CLASS}>{content}</div>;
  }
  return (
    <button type="button" className={THREAD_DETAILS_PANEL_AGENT_LINE_CLASS} onClick={open}>
      {content}
    </button>
  );
}
