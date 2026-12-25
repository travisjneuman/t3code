import { REMOTE_APP_SITE_INFO } from "@t3tools/contracts/forkExports";
import { ChevronDownIcon } from "lucide-react";
import type { MouseEvent } from "react";

import { Button } from "~/components/ui/button";
import { T3Wordmark } from "~/components/T3Wordmark";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

import { RemoteAppSiteIcon } from "./RemoteAppSiteIcon";
import { RemoteAppSendToThreadHost } from "./RemoteAppSendToThreadHost";
import { activeRemoteAppSite, unreadRemoteAppSites } from "./remoteAppState";
import { useAvailableRemoteAppSites } from "./useRemoteAppSites";
import { useRemoteAppState } from "./useRemoteAppState";

const SWITCHER_WIDTH_PROPERTY = "--remote-app-switcher-width";

/** `remoteAppSurface.css` starts the sidebar header's back/forward buttons after the switcher. */
function publishSwitcherWidth(element: HTMLElement) {
  const root = document.documentElement;
  const unobserve = observeResize(element, ([entry]) => {
    const width = entry?.borderBoxSize[0]?.inlineSize ?? element.offsetWidth;
    root.style.setProperty(SWITCHER_WIDTH_PROPERTY, `${width}px`);
  });
  return () => {
    unobserve();
    root.style.removeProperty(SWITCHER_WIDTH_PROPERTY);
  };
}

/**
 * The titlebar's surface switcher. It also hosts the receiver for text sent
 * from a web app, since it is mounted inside the router whenever the desktop
 * bridge exists.
 */
export function RemoteAppSwitcher() {
  const { state, bridge } = useRemoteAppState();
  const { sites } = useAvailableRemoteAppSites();
  if (bridge === undefined) return null;
  const site = activeRemoteAppSite(state);
  const siteLabel = site === undefined ? undefined : REMOTE_APP_SITE_INFO[site].label;
  // A static dot, never animated: some hidden web app finished a reply.
  const hasUnread = unreadRemoteAppSites(state, sites).length > 0;
  const host = <RemoteAppSendToThreadHost bridge={bridge} />;
  const current = (
    <>
      {site === undefined ? (
        <T3Wordmark aria-label="T3" className="h-2.5 w-auto shrink-0" />
      ) : (
        <RemoteAppSiteIcon site={site} className="size-4 shrink-0" />
      )}
      <span className="truncate">{siteLabel ?? "Code"}</span>
    </>
  );

  // The menu never lists the active surface; T3 is always there from a site.
  if (site === undefined && sites.length === 0) {
    return (
      <>
        {host}
        <div
          ref={publishSwitcherWidth}
          className="[&_svg]:-mx-0.5 ml-[var(--workspace-titlebar-content-left)] flex h-7 max-w-44 shrink-0 items-center gap-1 border border-transparent px-2 font-medium text-foreground text-sm tracking-tight"
        >
          {current}
        </div>
      </>
    );
  }

  const openMenu = (event: MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    void bridge.openSurfaceMenu({
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
    });
  };

  return (
    <>
      {host}
      <Button
        ref={publishSwitcherWidth}
        aria-haspopup="menu"
        aria-label={`Switch app surface, currently ${siteLabel ?? "ndev.t3code"}${
          hasUnread ? ", a web app finished a reply" : ""
        }`}
        className={cn(
          // Electron resolves drag regions in DOM order and ignores stacking, so without
          // an explicit no-drag the sidebar header's drag strip underneath eats the click.
          "pointer-events-auto relative z-10 ml-[var(--workspace-titlebar-content-left)] h-7 max-w-44 shrink-0 gap-1 rounded-md px-2 text-sm font-medium tracking-tight [-webkit-app-region:no-drag]",
          "border-transparent bg-transparent text-foreground shadow-none hover:bg-accent",
        )}
        size="sm"
        variant="ghost"
        data-remote-app-switcher
        onClick={openMenu}
      >
        {current}
        {hasUnread ? (
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-primary" />
        ) : null}
        <ChevronDownIcon className="size-3 opacity-60" />
      </Button>
    </>
  );
}
