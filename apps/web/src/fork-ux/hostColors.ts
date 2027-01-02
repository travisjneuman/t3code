/**
 * Deterministic, high-contrast per-host accent colors and compact 3-letter tags
 * derived from any host label. Fork add-on(compact-cards).
 */
const HOST_ACCENT_PALETTE = [
  "#3b82f6",
  "#a855f7",
  "#10b981",
  "#f59e0b",
  "#06b6d4",
  "#ec4899",
  "#6366f1",
  "#14b8a6",
  "#f97316",
  "#84cc16",
] as const;

const LOCAL_HOST_ACCENT = "#06b6d4";

function hashHostKey(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function hostAccentColor(labelOrId: string): string {
  const normalized = labelOrId.trim().toLowerCase();
  if (
    normalized.length === 0 ||
    normalized === "local" ||
    normalized === "localhost" ||
    normalized === "this computer"
  ) {
    return LOCAL_HOST_ACCENT;
  }
  return HOST_ACCENT_PALETTE[hashHostKey(normalized) % HOST_ACCENT_PALETTE.length]!;
}

/** Derives a compact uppercase tag (up to 3 alphanumeric characters) from any host label. */
export function normalizeHostShortTag(label: string): string {
  const tokens = label
    .trim()
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return "HST";
  if (tokens.length === 1) return tokens[0]!.slice(0, 3);
  if (tokens.length === 2) {
    const [first, second] = tokens as [string, string];
    if (second.length === 1) return `${first.slice(0, 2)}${second}`;
    return `${first[0]!}${second.slice(0, 2)}`;
  }
  return `${tokens[0]![0]!}${tokens[1]![0]!}${tokens.at(-1)![0]!}`;
}
