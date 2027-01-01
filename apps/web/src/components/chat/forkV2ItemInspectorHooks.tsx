/**
 * Fork add-on(thread-retention): cold-archive and retention-pruned tool output
 * placeholders and file-read excerpt guard, extracted from V2ItemInspector.tsx.
 */
import {
  isColdArchivedWorkerToolOutput,
  isPrunedWorkerToolOutput,
} from "@t3tools/contracts/forkExports";
import { T } from "gt-react";
import type { ReactNode } from "react";

export function renderForkRetainedToolOutput(output: string | null): ReactNode {
  if (isColdArchivedWorkerToolOutput(output)) {
    return (
      <div className="text-muted-foreground italic">
        <T>Archived in cold storage.</T>
      </div>
    );
  }
  if (isPrunedWorkerToolOutput(output)) {
    return (
      <div className="text-muted-foreground italic">
        <T>Output pruned by retention.</T>
      </div>
    );
  }
  return null;
}

export function isForkToolOutputPruned(output: string | null): boolean {
  return isPrunedWorkerToolOutput(output);
}
