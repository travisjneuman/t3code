/**
 * Lossless folding for oversized tool and worker outputs: keeps head and tail slices in context
 * while archiving the exact verbatim text into the zstd Cold Archive.
 * Fork add-on: agent-instructions.
 *
 * @module agent-instructions/SmartLogFolding
 */
import { archiveOutput, writeColdArchiveEntryAsync } from "../thread-retention/ColdArchive.ts";

const DEFAULT_MAX_CHARS = 24_000;
const DEFAULT_HEAD_CHARS = 6_000;
const DEFAULT_TAIL_CHARS = 6_000;

export interface FoldLargeToolTextOptions {
  readonly maxChars?: number;
  readonly headChars?: number;
  readonly tailChars?: number;
}

export interface FoldedToolTextResult {
  readonly text: string;
  readonly folded: boolean;
  readonly marker?: string;
  readonly omittedChars?: number;
  readonly omittedLines?: number;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function safeHeadEnd(text: string, targetEnd: number): number {
  if (targetEnd <= 0 || targetEnd >= text.length)
    return Math.max(0, Math.min(targetEnd, text.length));
  return isHighSurrogate(text.charCodeAt(targetEnd - 1)) &&
    isLowSurrogate(text.charCodeAt(targetEnd))
    ? targetEnd - 1
    : targetEnd;
}

function safeTailStart(text: string, targetStart: number): number {
  if (targetStart <= 0 || targetStart >= text.length) {
    return Math.max(0, Math.min(targetStart, text.length));
  }
  return isHighSurrogate(text.charCodeAt(targetStart - 1)) &&
    isLowSurrogate(text.charCodeAt(targetStart))
    ? targetStart + 1
    : targetStart;
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      lines += 1;
    }
  }
  return lines;
}

/**
 * Folds oversized text into `<head> + notice + <tail>`, archiving the full verbatim text into
 * the lossless zstd Cold Archive when `baseDir` is available. Returns `{ text, folded: false }`
 * unchanged when `text.length <= maxChars`.
 */
export function foldLargeToolText(
  baseDir: string | null,
  text: string,
  options?: FoldLargeToolTextOptions,
): FoldedToolTextResult {
  const maxChars = Math.max(0, Math.floor(options?.maxChars ?? DEFAULT_MAX_CHARS));
  const headChars = Math.max(0, Math.floor(options?.headChars ?? DEFAULT_HEAD_CHARS));
  const tailChars = Math.max(0, Math.floor(options?.tailChars ?? DEFAULT_TAIL_CHARS));

  if (text.length <= maxChars || headChars + tailChars >= text.length) {
    return { text, folded: false };
  }

  const headEnd = safeHeadEnd(text, headChars);
  const tailStart = tailChars > 0 ? safeTailStart(text, text.length - tailChars) : text.length;
  if (headEnd >= tailStart) {
    return { text, folded: false };
  }

  const head = text.slice(0, headEnd);
  const omitted = text.slice(headEnd, tailStart);
  const tail = text.slice(tailStart);
  const omittedChars = omitted.length;
  const omittedLines = countLines(omitted);

  let marker: string | undefined;
  const trimmedBaseDir = baseDir?.trim() ?? "";
  if (trimmedBaseDir.length > 0) {
    try {
      marker = archiveOutput(trimmedBaseDir, text);
    } catch {
      // Never fail a worker or tool return if the cold archive directory is unwritable.
      marker = undefined;
    }
  }

  const notice =
    marker !== undefined
      ? `[... folded ${omittedChars} chars / ${omittedLines} lines of output; full verbatim log archived losslessly at ${marker} ...]`
      : `[... folded ${omittedChars} chars / ${omittedLines} lines of output; cold archive unavailable ...]`;

  const foldedText = [head, notice, tail].filter((part) => part.length > 0).join("\n\n");

  return {
    text: foldedText,
    folded: true,
    ...(marker === undefined ? {} : { marker }),
    omittedChars,
    omittedLines,
  };
}

/**
 * Async variant of `foldLargeToolText` that offloads zstd compression and disk writes to the
 * libuv worker pool so large tool/worker outputs never stall the Node event loop.
 */
export async function foldLargeToolTextAsync(
  baseDir: string | null,
  text: string,
  options?: FoldLargeToolTextOptions,
): Promise<FoldedToolTextResult> {
  const maxChars = Math.max(0, Math.floor(options?.maxChars ?? DEFAULT_MAX_CHARS));
  const headChars = Math.max(0, Math.floor(options?.headChars ?? DEFAULT_HEAD_CHARS));
  const tailChars = Math.max(0, Math.floor(options?.tailChars ?? DEFAULT_TAIL_CHARS));

  if (text.length <= maxChars || headChars + tailChars >= text.length) {
    return { text, folded: false };
  }

  const headEnd = safeHeadEnd(text, headChars);
  const tailStart = tailChars > 0 ? safeTailStart(text, text.length - tailChars) : text.length;
  if (headEnd >= tailStart) {
    return { text, folded: false };
  }

  const head = text.slice(0, headEnd);
  const omitted = text.slice(headEnd, tailStart);
  const tail = text.slice(tailStart);
  const omittedChars = omitted.length;
  const omittedLines = countLines(omitted);

  let marker: string | undefined;
  const trimmedBaseDir = baseDir?.trim() ?? "";
  if (trimmedBaseDir.length > 0) {
    try {
      marker = await writeColdArchiveEntryAsync(trimmedBaseDir, text);
    } catch {
      marker = undefined;
    }
  }

  const notice =
    marker !== undefined
      ? `[... folded ${omittedChars} chars / ${omittedLines} lines of output; full verbatim log archived losslessly at ${marker} ...]`
      : `[... folded ${omittedChars} chars / ${omittedLines} lines of output; cold archive unavailable ...]`;

  const foldedText = [head, notice, tail].filter((part) => part.length > 0).join("\n\n");

  return {
    text: foldedText,
    folded: true,
    ...(marker === undefined ? {} : { marker }),
    omittedChars,
    omittedLines,
  };
}
