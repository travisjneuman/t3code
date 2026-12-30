/**
 * Subtle, high-contrast per-host dot colors for fleet environments with a deterministic fallback
 * for any additional host. Fork add-on(compact-cards).
 */
const FALLBACK_HOST_PALETTE = [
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
  if (normalized.length === 0) return "#06b6d4";
  if (normalized.includes("desk")) return "#3b82f6";
  if (normalized.includes("omarchy")) return "#a855f7";
  if (normalized.includes("yoga")) return "#10b981";
  if (normalized.includes("serve")) return "#f59e0b";
  if (
    normalized.includes("mpm") ||
    normalized.includes("mac") ||
    normalized === "local" ||
    normalized.includes("this computer") ||
    normalized.includes("localhost")
  ) {
    return "#06b6d4";
  }
  return FALLBACK_HOST_PALETTE[hashHostKey(normalized) % FALLBACK_HOST_PALETTE.length]!;
}
