import type {
  RemoteAppSite,
  RemoteAppTheme,
  RemoteAppThemeColors,
} from "@t3tools/contracts/forkExports";

import { normalizeRemoteAppTheme } from "./RemoteAppTheme.ts";

type Rgba = { readonly r: number; readonly g: number; readonly b: number; readonly a: number };

const HEX_COLOR = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i;

const parseHex = (value: string): Rgba | null => {
  const match = HEX_COLOR.exec(value.trim());
  if (match === null) return null;
  const rgb = Number.parseInt(match[1]!, 16);
  return {
    r: (rgb >> 16) & 0xff,
    g: (rgb >> 8) & 0xff,
    b: rgb & 0xff,
    a: match[2] === undefined ? 1 : Number.parseInt(match[2], 16) / 255,
  };
};

const mix = (from: Rgba, to: Rgba, amount: number): Rgba => ({
  r: from.r + (to.r - from.r) * amount,
  g: from.g + (to.g - from.g) * amount,
  b: from.b + (to.b - from.b) * amount,
  a: 1,
});

const toHex = ({ r, g, b }: Rgba): string =>
  `#${[r, g, b].map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`;

/** Space-separated `h s% l%`, the triplet form Claude and Grok wrap in `hsl()`. */
const toHslTriplet = ({ r, g, b }: Rgba): string => {
  const [red, green, blue] = [r / 255, g / 255, b / 255];
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const lightness = (max + min) / 2;
  const delta = max - min;
  if (delta === 0) return `0 0% ${(lightness * 100).toFixed(1)}%`;
  const saturation = delta / (1 - Math.abs(2 * lightness - 1));
  const hue =
    max === red
      ? ((green - blue) / delta + (green < blue ? 6 : 0)) * 60
      : max === green
        ? ((blue - red) / delta + 2) * 60
        : ((red - green) / delta + 4) * 60;
  return `${hue.toFixed(1)} ${(saturation * 100).toFixed(1)}% ${(lightness * 100).toFixed(1)}%`;
};

/**
 * The theme roles as opaque colors. Translucent roles (T3 borders are white at
 * a few percent) are flattened onto the canvas, because the sites mix their own
 * opacity into these tokens.
 */
const resolvePalette = (colors: RemoteAppThemeColors) => {
  const canvas = parseHex(colors.canvas) ?? { r: 10, g: 10, b: 10, a: 1 };
  const solid = (value: string, fallback: Rgba): Rgba => {
    const color = parseHex(value);
    return color === null ? fallback : mix(canvas, { ...color, a: 1 }, color.a);
  };
  const text = solid(colors.text, { r: 245, g: 245, b: 245, a: 1 });
  const textMuted = solid(colors.textMuted, mix(canvas, text, 0.5));
  const surface = solid(colors.surface, mix(canvas, text, 0.03));
  const accent = solid(colors.accent, { r: 52, g: 107, b: 241, a: 1 });
  return {
    canvas,
    text,
    textMuted,
    textSecondary: mix(textMuted, text, 0.45),
    surface,
    surfaceRaised: solid(colors.surfaceRaised, surface),
    surfaceOverlay: solid(colors.surfaceOverlay, surface),
    hover: mix(surface, text, 0.06),
    active: mix(surface, text, 0.1),
    sidebar: solid(colors.sidebar, canvas),
    sidebarText: solid(colors.sidebarForeground, text),
    sidebarSelected: solid(colors.sidebarRowSelected, surface),
    border: solid(colors.border, mix(canvas, text, 0.1)),
    message: solid(colors.messageSurface, surface),
    accent,
    accentHover: solid(colors.messageActionHover, mix(accent, text, 0.12)),
    accentForeground: solid(colors.accentForeground, { r: 255, g: 255, b: 255, a: 1 }),
    accentSurface: mix(canvas, accent, 0.22),
  };
};

type Palette = ReturnType<typeof resolvePalette>;

const declarations = (entries: Record<string, string>): string =>
  Object.entries(entries)
    .map(([name, value]) => `  ${name}: ${value} !important;`)
    .join("\n");

const pageBase = (palette: Palette, colorScheme: string): string => `
html,
body {
  color-scheme: ${colorScheme} !important;
  background-color: ${toHex(palette.canvas)} !important;
  scrollbar-color: ${toHex(palette.active)} transparent !important;
}`;

/* In a narrow ChatGPT sidebar its section title ("ChatGPT", "Space",
   "Scheduled") stays on the first line and the header buttons wrap below it,
   rather than clipping the title beside the icon rail. */
const CHATGPT_HEADER_WRAP_CSS = `#app-shell-sidebar [class*="@container/navigation-header"] {
  flex-wrap: wrap !important;
  row-gap: 4px !important;
  height: auto !important;
  min-height: var(--sidebar-navigation-header-height, 2rem) !important;
}
#app-shell-sidebar [class*="@container/navigation-header"] > a {
  min-width: max-content !important;
}`;

const buildChatGptCss = (palette: Palette, colorScheme: string): string => {
  const canvas = toHex(palette.canvas);
  const raised = toHex(palette.surfaceRaised);
  const hover = toHex(palette.hover);
  const text = toHex(palette.text);
  const textSecondary = toHex(palette.textSecondary);
  const textMuted = toHex(palette.textMuted);
  // ChatGPT declares its tokens on :where(:root) and :where([data-theme]).
  // Hover and border tokens are translucent whites over these surfaces, so
  // they stay the site's own.
  return `/* ndev.t3code theme for the isolated ChatGPT surface. */
:root,
body,
[data-theme] {
${declarations({
  "--color-surface": canvas,
  "--color-surface-secondary": canvas,
  "--color-surface-canvas": canvas,
  "--color-surface-recovery": canvas,
  "--color-token-main-surface-primary": canvas,
  "--app-color-background-surface": canvas,
  "--app-color-background-surface-under": canvas,
  "--main-surface-primary": canvas,
  "--color-surface-tertiary": raised,
  "--color-surface-elevated": raised,
  "--color-surface-elevated-secondary": raised,
  "--color-surface-card": raised,
  "--app-color-background-elevated-primary": raised,
  "--color-background-composer-surface": raised,
  "--composer-background-color": raised,
  "--composer-surface": raised,
  "--composer-surface-primary": raised,
  "--composer-surface-secondary": raised,
  "--main-surface-secondary": raised,
  "--main-surface-tertiary": raised,
  "--color-background-composer-action-bar": toHex(palette.surface),
  "--color-background-home-suggestion-hover": toHex(palette.surface),
  "--app-color-background-elevated-secondary": hover,
  "--color-background-callout-surface": hover,
  "--color-background-primary-soft": hover,
  "--color-background-secondary-soft": hover,
  "--color-background-secondary-solid": hover,
  "--app-shell-sidebar-popover-background": toHex(palette.surfaceOverlay),
  "--sidebar-surface-primary": toHex(palette.sidebar),
  "--sidebar-surface-secondary": toHex(palette.sidebar),
  "--color-background-user-message": toHex(palette.message),
  "--color-text": text,
  "--color-text-emphasis": text,
  "--color-text-prose": text,
  "--color-text-primary": text,
  "--color-token-text-primary": text,
  "--color-token-foreground": text,
  "--text-primary": text,
  "--color-text-secondary": textSecondary,
  "--color-token-text-secondary": textSecondary,
  "--text-secondary": textSecondary,
  "--color-text-tertiary": textMuted,
  "--color-token-text-tertiary": textMuted,
  "--color-token-description-foreground": textMuted,
  "--text-tertiary": textMuted,
})}
}
${CHATGPT_HEADER_WRAP_CSS}
${pageBase(palette, colorScheme)}`;
};

const buildClaudeCss = (palette: Palette, colorScheme: string): string => {
  const h = toHslTriplet;
  // Claude re-declares its tokens on nested .cds-root wrappers and its frame
  // tokens on .dframe-root/.dframe-sidebar, so the override lands there too.
  return `/* ndev.t3code theme for the isolated Claude surface. */
:root,
body,
.cds-root,
.dframe-root,
.dframe-sidebar,
.dframe-card {
${declarations({
  "--df-bg-page-hsl": h(palette.canvas),
  "--df-bg-page": toHex(palette.canvas),
  "--df-sidebar-bg": toHex(palette.sidebar),
  "--df-hover": toHex(palette.hover),
  "--cds-page-bg": toHex(palette.canvas),
  "--background-color-page": toHex(palette.canvas),
  "--cds-surface-0": toHex(palette.sidebar),
  "--cds-surface-1": toHex(palette.canvas),
  "--cds-surface-2": toHex(palette.surface),
  "--cds-surface-3": toHex(palette.hover),
  "--cds-surface-panel": toHex(palette.surface),
  "--cds-surface-popover": toHex(palette.surfaceOverlay),
  "--cds-neutral-50": toHex(palette.canvas),
  "--cds-text-primary": toHex(palette.text),
  "--cds-text-secondary": toHex(palette.textSecondary),
  "--cds-text-muted": toHex(palette.textMuted),
  "--cds-text-accent": toHex(palette.accent),
  "--cds-fill-accent": toHex(palette.accent),
  "--cds-fill-accent-hover": toHex(palette.accentHover),
  "--cds-role-accent-fill": toHex(palette.accent),
  "--cds-role-accent-fill-hover": toHex(palette.accentHover),
  "--cds-role-accent-on": toHex(palette.accentForeground),
  "--cds-bg-accent": toHex(palette.accentSurface),
  "--cds-bg-accent-chip": toHex(palette.accentSurface),
  "--cds-fill-brand": toHex(palette.accent),
  "--cds-fill-brand-hover": toHex(palette.accentHover),
  "--cds-clay-emphasized": toHex(palette.accent),
  "--cds-on-brand": toHex(palette.accentForeground),
  "--cds-bg-user-message": toHex(palette.message),
  "--cds-role-tooltip-bg": toHex(palette.surfaceOverlay),
  "--cds-role-tooltip-fg": toHex(palette.text),
  "--cds-bg-editor-canvas": toHex(palette.surface),
  "--bg-000": h(palette.surfaceRaised),
  "--bg-100": h(palette.canvas),
  "--bg-200": h(palette.sidebar),
  "--bg-300": h(palette.sidebar),
  "--bg-400": h(palette.sidebar),
  "--bg-500": h(palette.sidebar),
  "--text-000": h(palette.text),
  "--text-100": h(palette.text),
  "--text-200": h(palette.textSecondary),
  "--text-300": h(palette.textSecondary),
  "--text-400": h(palette.textMuted),
  "--text-500": h(palette.textMuted),
  "--accent-000": h(palette.accentHover),
  "--accent-100": h(palette.accent),
  "--accent-200": h(palette.accent),
  "--accent-900": h(palette.accentSurface),
  "--accent-brand": h(palette.accent),
  "--brand-100": h(palette.accent),
  "--oncolor-100": h(palette.accentForeground),
})}
}
${pageBase(palette, colorScheme)}`;
};

const buildGrokCss = (palette: Palette, colorScheme: string): string => {
  const h = toHslTriplet;
  return `/* ndev.t3code theme for the isolated Grok surface. */
:root,
body {
${declarations({
  "--background": toHex(palette.canvas),
  "--background-color": h(palette.canvas),
  "--surface-base": h(palette.canvas),
  "--surface-inset": h(palette.surface),
  "--surface-l1": h(palette.surface),
  "--surface-l1-hover": h(palette.hover),
  "--surface-l2": h(palette.hover),
  "--surface-l2-active": h(palette.active),
  "--surface-l3": h(palette.active),
  "--surface-l4": h(palette.active),
  "--surface-l4-hover": h(palette.active),
  "--surface-elevated": h(palette.surfaceOverlay),
  "--surface-composer": h(palette.surfaceRaised),
  "--surface-user-bubble": h(palette.message),
  "--warm-white": h(palette.surface),
  "--input-background": toHex(palette.surfaceRaised),
  "--input-hover": toHex(palette.hover),
  "--input-button-background": toHex(palette.hover),
  "--input-button-background-hover": toHex(palette.active),
  "--popover": toHex(palette.surfaceOverlay),
  "--card-foreground": h(palette.text),
  "--popover-foreground": h(palette.text),
  "--fg-primary": h(palette.text),
  "--fg-secondary": h(palette.textSecondary),
  "--fg-tertiary": h(palette.textMuted),
  "--fg-quaternary": h(palette.textMuted),
  "--fg-accent": h(palette.accent),
  "--fg-accent-hover": h(palette.accentHover),
  "--fg-link": h(palette.accent),
  "--border": h(palette.border),
  "--muted": h(palette.surface),
  "--accent": h(palette.hover),
  "--accent-foreground": h(palette.text),
  "--secondary-foreground": h(palette.text),
  "--sidebar-background": h(palette.sidebar),
  "--sidebar-foreground": h(palette.sidebarText),
  "--sidebar-accent": h(palette.sidebarSelected),
  "--sidebar-accent-foreground": h(palette.sidebarText),
  "--sidebar-border": h(palette.border),
  "--cookie-consent-surface": toHex(palette.canvas),
})}
}
/* Grok's composer hint uses this class without shipping a rule for it, so it
   inherits the light prose body gray. */
.text-fg-secondary {
  color: hsl(var(--fg-secondary));
}
${pageBase(palette, colorScheme)}`;
};

const buildGeminiCss = (
  palette: Palette,
  colorScheme: string,
): string => `/* ndev.t3code theme for the isolated Gemini surface. */
:root,
body {
${declarations({
  "--gem-sys-color--surface": toHex(palette.canvas),
  "--gem-sys-color--surface-dim": toHex(palette.sidebar),
  "--gem-sys-color--surface-bright": toHex(palette.surfaceRaised),
  "--gem-sys-color--surface-container-lowest": toHex(palette.sidebar),
  "--gem-sys-color--surface-container-low": toHex(palette.sidebar),
  "--gem-sys-color--surface-container": toHex(palette.surface),
  "--gem-sys-color--surface-container-high": toHex(palette.hover),
  "--gem-sys-color--surface-container-highest": toHex(palette.active),
  "--gem-sys-color--on-surface": toHex(palette.text),
  "--gem-sys-color--on-surface-variant": toHex(palette.textSecondary),
  "--gem-sys-color--on-surface-low": toHex(palette.textMuted),
  "--gem-sys-color--outline": toHex(palette.textMuted),
  "--gem-sys-color--outline-variant": toHex(palette.border),
  "--gem-sys-color--outline-low": toHex(palette.border),
  "--gem-sys-color--primary": toHex(palette.accent),
  "--gem-sys-color--on-primary": toHex(palette.accentForeground),
  "--gem-sys-color--primary-container": toHex(palette.accentSurface),
  "--gem-sys-color--on-primary-container": toHex(palette.text),
  "--lumi-sys-color--surface": toHex(palette.canvas),
  "--lumi-sys-color--surface-dim": toHex(palette.sidebar),
  "--lumi-sys-color--surface-bright": toHex(palette.surfaceRaised),
  "--lumi-sys-color--on-surface": toHex(palette.text),
  "--lumi-sys-color-acc-color--accent-fixed": toHex(palette.accent),
  "--mat-app-background-color": toHex(palette.canvas),
  "--mat-app-text-color": toHex(palette.text),
  "--mat-divider-color": toHex(palette.border),
  "--bard-color-synthetic--chat-window-surface": toHex(palette.canvas),
  "--bard-color-synthetic--chat-window-surface-container": toHex(palette.canvas),
  "--bard-color-synthetic--chat-window-surface-container-highest": toHex(palette.canvas),
  "--bard-color-synthetic--mat-card-background": toHex(palette.surface),
  "--bard-color-sidenav-background-mobile": toHex(palette.sidebar),
  "--bard-color-response-container-flipped-background": toHex(palette.message),
})}
}
/* The greeting glow and blurred gradient blobs repaint constantly and clash with the T3 canvas. */
.nl-blob,
.lm-glow {
  display: none !important;
}
${pageBase(palette, colorScheme)}`;

/* Perplexity's tokens are full colors, set on every color-scheme scope. Its
   translucent overlays derive from its own white or black and stay as shipped. */
const buildPerplexityCss = (palette: Palette, colorScheme: string): string => {
  const accent = toHex(palette.accent);
  const accentHover = toHex(palette.accentHover);
  const tint = (alpha: number) => `rgb(from ${accent} r g b / ${alpha})`;
  return `/* ndev.t3code theme for the isolated Perplexity surface. */
:root,
[data-color-scheme],
.dark,
.light {
${declarations({
  "--bg-base": toHex(palette.canvas),
  "--bg-raised": toHex(palette.surfaceRaised),
  "--bg-inverse": toHex(palette.text),
  "--surface-base": toHex(palette.canvas),
  "--surface-raised": toHex(palette.surfaceRaised),
  "--surface-underlay": toHex(palette.sidebar),
  "--surface-inverse": toHex(palette.text),
  "--fg-primary": toHex(palette.text),
  "--fg-secondary": toHex(palette.textSecondary),
  "--fg-tertiary": toHex(palette.textMuted),
  "--fg-inverse": toHex(palette.canvas),
  "--border-base": toHex(palette.border),
  "--border-soft": toHex(palette.border),
  "--border-inverse": toHex(palette.canvas),
  "--accent-bg-strong": accent,
  "--accent-bg-soft": tint(0.09),
  "--accent-bg-subtle": tint(0.055),
  "--accent-bg-selection": tint(0.09),
  "--accent-fg-primary": accent,
  "--accent-fg-secondary": tint(0.65),
  "--accent-border-strong": accent,
  "--accent-border-subtle": tint(0.055),
  "--accent-border-focus": accent,
  "--link-accent-fg-idle": accent,
  "--link-accent-fg-hover": accentHover,
  "--link-accent-fg-active": accentHover,
  "--action-bg-on": accent,
  "--action-solid-accent-bg-idle": accent,
  "--action-solid-accent-bg-hover": accentHover,
  "--action-solid-accent-bg-active": accentHover,
  "--action-solid-accent-fg-idle": accent,
})}
}
${pageBase(palette, colorScheme)}`;
};

/* Sites ship app-region CSS for their own desktop apps (ChatGPT marks its whole
   52px header draggable). Inside a view that turns their header controls into
   window drag handles; the host titlebar already drags the window. */
const SITE_NO_DRAG_CSS = `*, *::before, *::after {
  -webkit-app-region: no-drag !important;
}`;

/* Each site's sidebar is pinned to T3's sidebar width so the host titlebar and
   footer columns line up with the page's own sidebar edge. The rules only read
   --t3code-sidebar-width, which buildRemoteAppSidebarWidthScript sets on the
   root element, so resizing T3's sidebar never reinserts the stylesheet; with
   no width set they match nothing and the site keeps its own width. A
   stylesheet !important beats the inline custom properties Grok and ChatGPT
   set. */
const PINNED = ":root[data-t3code-sidebar-width]";

/** Sets or, for null, removes the sidebar width pin on the page's root element. */
export const buildRemoteAppSidebarWidthScript = (width: number | null): string => {
  const pinned = width !== null && Number.isFinite(width) ? Math.round(width) : null;
  return `(() => {
  const root = document.documentElement;
  if (!root) return;
  const width = ${JSON.stringify(pinned)};
  if (width === null) {
    root.removeAttribute("data-t3code-sidebar-width");
    root.style.removeProperty("--t3code-sidebar-width");
    return;
  }
  root.style.setProperty("--t3code-sidebar-width", width + "px");
  root.setAttribute("data-t3code-sidebar-width", String(width));
})();`;
};

interface RemoteSiteTheme {
  /** Repaints the site's own design tokens with the active T3 palette. */
  readonly css: (palette: Palette, colorScheme: string) => string;
  /** Pins the site's sidebar to T3's width; see PINNED. */
  readonly sidebarWidthCss: string;
}

/**
 * The theme treatment of each themeable site. Each only remaps the site's own
 * design tokens, so apart from the pinned sidebar width (and ChatGPT's header
 * wrap) their layouts stay as the sites ship them. A site without an
 * entry keeps its own look and sidebar width.
 */
const SITE_THEMES: Partial<Record<RemoteAppSite, RemoteSiteTheme>> = {
  chatgpt: {
    css: buildChatGptCss,
    // Only while ChatGPT's own panel is open, so its collapse still works. The
    // inner panel carries an inline width from --codex-sidebar-preferred-width.
    sidebarWidthCss: `${PINNED} {
  --codex-sidebar-preferred-width: var(--t3code-sidebar-width) !important;
}
${PINNED} [data-app-shell-sidebar-open="true"] [style*="--app-shell-left-panel-width"] {
  --app-shell-left-panel-width: var(--t3code-sidebar-width) !important;
}
${PINNED} [data-app-shell-sidebar-open="true"] aside.app-shell-left-panel > div > div {
  width: 100% !important;
  min-width: 0 !important;
}`,
  },
  claude: {
    css: buildClaudeCss,
    sidebarWidthCss: `${PINNED} aside.dframe-sidebar {
  width: var(--t3code-sidebar-width) !important;
  min-width: var(--t3code-sidebar-width) !important;
  max-width: var(--t3code-sidebar-width) !important;
}`,
  },
  grok: {
    css: buildGrokCss,
    // Grok's sidebar is content-box with a 1px edge border.
    sidebarWidthCss: `${PINNED},
${PINNED} [style*="--sidebar-width"] {
  --sidebar-width: calc(var(--t3code-sidebar-width) - 1px) !important;
}`,
  },
  gemini: {
    css: buildGeminiCss,
    sidebarWidthCss: `${PINNED},
${PINNED} bard-sidenav {
  --bard-sidenav-open-width: var(--t3code-sidebar-width) !important;
}`,
  },
  perplexity: {
    css: buildPerplexityCss,
    // The nav sizes its rows from --sidebar-pinned-width; its wrapper carries
    // an inline width, 56px while collapsed to the icon rail, which stays.
    sidebarWidthCss: `${PINNED} [style*="--sidebar-pinned-width"] {
  --sidebar-pinned-width: var(--t3code-sidebar-width) !important;
}
${PINNED} .w-sideBarWidth:has(> nav):not([style*="width: 56px"]) {
  width: var(--t3code-sidebar-width) !important;
}`,
  },
};

/** Whether the site gets the T3 palette and the sidebar width pin. */
export const isThemeableRemoteAppSite = (site: RemoteAppSite): boolean =>
  SITE_THEMES[site] !== undefined;

/**
 * The stylesheet inserted into a site's own pages: for every site the no-drag
 * rule, and for a themeable site the active T3 palette and the sidebar pin.
 */
export const buildRemoteSiteThemeCss = (site: RemoteAppSite, input: RemoteAppTheme): string => {
  const siteTheme = SITE_THEMES[site];
  if (siteTheme === undefined) return `${SITE_NO_DRAG_CSS}\n`;
  const theme = normalizeRemoteAppTheme(input);
  const colorScheme = theme.appearance === "dark" ? "dark" : "light";
  const css = siteTheme.css(resolvePalette(theme.colors), colorScheme);
  return `${SITE_NO_DRAG_CSS}\n${css}\n\n${siteTheme.sidebarWidthCss}\n`;
};
