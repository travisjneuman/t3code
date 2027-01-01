# Fork Design Summary

Concise UI and styling reference for fork work. Upstream rules remain authoritative in
[`10_web-ui.md`](10_web-ui.md), [`14_i18n.md`](14_i18n.md), and
[`18_client-parity.md`](18_client-parity.md).

## Primitives and Styling

- **Shared controls:** consume `apps/web/src/components/ui/*` via `variant` and `size` props. Put
  layout classes on parent containers; never restyle primitives or imitate them with raw controls.
- **Tailwind + theme variants:** style components with Tailwind classes and `@variant dark` /
  `@variant light`. Reserve inline styles for runtime values and `apps/web/src/fork-ux/forkStyles.css`
  for fork-scoped CSS rules that utility classes cannot express.
- **GPU discipline:** avoid continuously repainting CSS animations; park pollers and transitions
  when tabs or windows are idle/hidden.

## Text Direction and Composition

- Follow `10_web-ui.md` direction rules: `dir="ltr"` for non-monospace paths/commands/branches,
  `dir="auto"` for user/agent truncated text, `dir={textDirection(text)}` for mixed titles and
  unclamped prose, and `<bdi>` around embedded names.
- Use `ComposerBanner` and `ComposerBannerStack` for composer notices; plug fork banners into
  `apps/web/src/forkComposerBanners.ts`.

## React Compiler and Large Components

- Every component and hook under `apps/web/src` must compile cleanly with React Compiler. Do not
  add manual `useMemo`, `useCallback`, or `"use memo"`, and avoid reading refs during render or
  unreasoned `useEffect` state syncing.
- In long-lived components (`ChatView`, `ChatComposer`), keep handlers as plain functions and wrap
  outbound callbacks with `useStableCallback` to avoid V8 shared-closure retention.

## Pop-Out Windows and Portals

- Never assume global `window` or `document` in surfaces that can render inside a pop-out window.
  Use `useOwnerWindow()`, `usePortalContainer()`, `observeResize()`, `isElementOfAnyWindow()`, and
  per-window `DialogWindow` / confirmation queues.

## Fork UI Slots and i18n Parity

- Mount fork UI through declarative registries (`forkRootHosts.tsx`, `forkSlots.ts`,
  `ForkSidebarExtensions.tsx`, `ForkChatViewExtensions.tsx`, `forkSettingsPanelsHooks.tsx`) rather
  than inlining components in upstream files.
- Wrap all fork user-visible copy in GT (`<T>`, `useGT()`, `msg`) with zero
  `t3code/no-untranslated-copy` suppressions. Maintain all 10 non-English locales in the fork
  overlay catalogs (`apps/web/src/i18n/fork-translations/*.json` and
  `apps/desktop/src/i18n/fork-translations/*.json`).
