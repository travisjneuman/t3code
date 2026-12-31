/**
 * Sidebar marker, hover card line, and thread menu actions ("Hand back" /
 * "Move back to Other Agents") for continued external sessions. Fork add-on.
 * @module external-sessions/handBack
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { continuedThreadOriginInstanceId } from "@t3tools/contracts/forkExports";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { getMessages, mSource, msg, T, Var } from "gt-react";
import { ImportIcon } from "lucide-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import type { MessageResolver } from "../i18n/messages";
import { getProviderInstanceEntry } from "../providerInstances";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import { externalSessionHandBack, externalSessionRelease } from "./atoms";

interface ContinuedThread {
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly modelSelection: ModelSelection;
}

export type HandBackMenuId = "hand-back" | "move-back";

export const isHandBackMenuId = (value: string | null): value is HandBackMenuId =>
  value === "hand-back" || value === "move-back";

/** The origin agent's name as this environment shows it, e.g. "Claude Code". */
const originName = (environmentId: EnvironmentId, threadId: ThreadId): string | null => {
  const origin = continuedThreadOriginInstanceId(threadId);
  if (origin === null) return null;
  const providers =
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.providers ?? [];
  return getProviderInstanceEntry(providers, origin)?.displayName ?? origin;
};

/**
 * Puts a continued thread's ways back first: "Hand back to <agent>" while the
 * thread is set to another agent, and "Move back to Other Agents", each where
 * this connection may run it.
 */
export const withHandBackMenuItem = <MenuId extends string>(
  items: ReadonlyArray<ContextMenuItem<MenuId>>,
  thread: ContinuedThread,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<MenuId | HandBackMenuId>> => {
  const origin = continuedThreadOriginInstanceId(thread.id);
  if (origin === null) return items;
  const added: Array<ContextMenuItem<HandBackMenuId>> = [];
  // Read at menu time; each shows only where this connection's grants allow it.
  if (
    thread.modelSelection.instanceId !== origin &&
    appAtomRegistry.get(externalSessionHandBack.permissionAtom(thread.environmentId))
  ) {
    const name = originName(thread.environmentId, thread.id) ?? origin;
    added.push({ id: "hand-back", label: resolve(msg`Hand back to ${{ name }}`), icon: "undo-2" });
  }
  if (appAtomRegistry.get(externalSessionRelease.permissionAtom(thread.environmentId))) {
    added.push({
      id: "move-back",
      label: resolve(msg("Move back to Other Agents")),
      icon: "archive",
    });
  }
  if (added.length === 0) return items;
  const [first, ...rest] = items;
  return first === undefined ? added : [...added, { ...first, separatorBefore: true }, ...rest];
};

export const handBackThread = async (
  threadRef: ScopedThreadRef,
  action: HandBackMenuId,
): Promise<void> => {
  const request = {
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId },
  };
  const result =
    action === "hand-back"
      ? await runAtomCommand(appAtomRegistry, externalSessionHandBack, request, {
          reportFailure: false,
        })
      : await runAtomCommand(appAtomRegistry, externalSessionRelease, request, {
          reportFailure: false,
        });
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: action === "hand-back" ? m(msg("Failed to hand back")) : m(msg("Failed to move back")),
      description: error instanceof Error ? error.message : m(msg("An error occurred.")),
    }),
  );
};

/** The row's marker; the row's own tooltip names the origin. */
export function ContinuedThreadMarker(props: { readonly threadId: ThreadId }) {
  if (continuedThreadOriginInstanceId(props.threadId) === null) return null;
  return (
    <span className="inline-flex shrink-0 items-center text-sidebar-muted-foreground/70">
      <ImportIcon aria-hidden className="size-3" />
    </span>
  );
}

/** "Continued from <agent>" in the row's hover card. */
export function ContinuedFromLine(props: {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
}) {
  const name = originName(props.environmentId, props.threadId);
  if (name === null) return null;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <ImportIcon aria-hidden className="size-3 shrink-0 stroke-muted-foreground" />
      <div className="min-w-0 truncate text-foreground/75">
        <T>
          Continued from <Var>{name}</Var>
        </T>
      </div>
    </div>
  );
}
