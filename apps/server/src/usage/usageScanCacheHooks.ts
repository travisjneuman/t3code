/**
 * Fork add-on(serve-efficiency): byte-cap compaction helpers for usage scan `.changes`
 * journals, extracted from usageScanCache.ts.
 */
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

import type { CachedFile, ScanCache } from "./usageScanCache.ts";

/** Compact `.changes` once its delta reaches 4 MiB under the 25% row ratio threshold. */
export const SCAN_CACHE_MAX_CHANGES_BYTES = 4 * 1024 * 1024;

function estimateRecordBytes(record: UsageRecord): number {
  let bytes = 64 + (record.dedupeKey === null ? 4 : record.dedupeKey.length + 2);
  if (record.rateModel !== undefined) bytes += 5;
  if (record.unresolvedServiceTierTurnId !== undefined) {
    bytes += record.unresolvedServiceTierTurnId.length + 3;
  }
  if (record.cacheCreation1hTokens !== undefined && record.cacheCreation1hTokens > 0) bytes += 8;
  if (record.modelCalls !== undefined && record.modelCalls > 1) bytes += 4;
  return bytes;
}

export function estimateEntryBytes(path: string, entry: CachedFile): number {
  let bytes =
    path.length +
    96 +
    (entry.position.fileId === undefined ? 0 : entry.position.fileId.length + 8) +
    entry.malformedRecords.length * 14 +
    (entry.position.state === null ? 0 : 180);
  for (const record of entry.records) bytes += estimateRecordBytes(record);
  for (const record of entry.tailRecords) bytes += estimateRecordBytes(record);
  return bytes;
}

export function estimateScanCacheBytes(cache: ScanCache): number {
  let bytes = 256;
  for (const [path, entry] of cache) bytes += estimateEntryBytes(path, entry);
  return bytes;
}

/** True when existing plus newly changed `.changes` bytes reach the compaction cap. */
export function exceedsScanCacheChangesBudget(
  changes: ScanCache,
  initialChangesBytes: number,
  maxChangesBytes: number,
): boolean {
  let bytes = initialChangesBytes;
  if (bytes >= maxChangesBytes) return true;
  for (const [path, entry] of changes) {
    bytes += estimateEntryBytes(path, entry);
    if (bytes >= maxChangesBytes) return true;
  }
  return false;
}
