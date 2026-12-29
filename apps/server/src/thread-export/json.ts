/**
 * Encodes a thread's persisted projection with wire `*Json` schemas under a
 * versioned export envelope (`t3-thread-export` v1). Fork add-on: thread export.
 */
import {
  THREAD_EXPORT_JSON_FORMAT,
  THREAD_EXPORT_JSON_VERSION,
} from "@t3tools/contracts/forkExports";
import {
  OrchestrationV2ThreadProjectionJson,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type ExportProject, hiddenTurnItemIds } from "./projectionView.ts";
import type { ThreadExportOmissions } from "./redact.ts";

const encodeProjection = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson);

export const renderThreadJson = (input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly project: ExportProject | null;
  readonly exportedAt: string;
  readonly omissions: ThreadExportOmissions;
}) =>
  encodeProjection(input.projection).pipe(
    Effect.map((encoded) => {
      const { thread, runs, turnItems, visibleTurnItems, updatedAt, ...records } = encoded;
      const document = {
        format: THREAD_EXPORT_JSON_FORMAT,
        version: THREAD_EXPORT_JSON_VERSION,
        exportedAt: input.exportedAt,
        thread,
        project: input.project,
        runs,
        items: turnItems,
        hiddenItemIds: [...hiddenTurnItemIds(input.projection)],
        inheritedItems: visibleTurnItems.filter((row) => row.visibility !== "local"),
        records,
        projectionUpdatedAt: updatedAt,
        omitted: input.omissions,
      };
      return `${JSON.stringify(document, null, 2)}\n`;
    }),
  );
