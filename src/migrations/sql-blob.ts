/**
 * Exact SQL framing for Migration V1.
 *
 * The blob is the human review artifact. Execution slices UTF-8 byte ranges.
 * There is no delimiter parser, breakpoint marker, or comment search.
 */

import { decodeUtf8, type Sha256, utf8Bytes } from "./identity";
import { encodeSqlBlob } from "./v1-parse";
import { corrupt, refuse } from "./v1-parse-shared";
import type { MigrationDispatchV1, MigrationSqlRangeV1 } from "./v1-types";

const DISPLAY_SEPARATOR = utf8Bytes("\n\n");

export function encodeSqlText(text: string): Uint8Array {
  if (text.includes("\r")) refuse("SQL refuses CR");
  if (text.startsWith("\uFEFF")) refuse("SQL refuses BOM");
  return utf8Bytes(text);
}

export function composeSqlBlob(fragments: readonly string[]): {
  bytes: Uint8Array;
  ranges: MigrationSqlRangeV1[];
  sqlHash: Sha256;
} {
  const encoded = fragments.map(encodeSqlText);
  let total = 0;
  for (let i = 0; i < encoded.length; i++) {
    if (i > 0) total += DISPLAY_SEPARATOR.length;
    total += encoded[i]!.length;
  }
  const bytes = new Uint8Array(total);
  const ranges: MigrationSqlRangeV1[] = [];
  let offset = 0;
  for (let i = 0; i < encoded.length; i++) {
    if (i > 0) {
      bytes.set(DISPLAY_SEPARATOR, offset);
      offset += DISPLAY_SEPARATOR.length;
    }
    const fragment = encoded[i]!;
    bytes.set(fragment, offset);
    ranges.push({ dispatchId: "", offset, length: fragment.length });
    offset += fragment.length;
  }
  return { bytes, sqlHash: encodeSqlBlob(bytes), ranges };
}

export function validateSqlRanges(
  bytes: Uint8Array,
  dispatches: readonly MigrationDispatchV1[]
): void {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  )
    refuse("SQL refuses BOM");
  if (bytes.includes(0x0d)) refuse("SQL refuses CR");
  try {
    decodeUtf8(bytes);
  } catch {
    refuse("SQL must be valid UTF-8");
  }
  const sqlHash = encodeSqlBlob(bytes);
  const unique: MigrationDispatchV1[] = [];
  const seen = new Set<string>();
  for (const dispatch of dispatches) {
    if (seen.has(dispatch.dispatchId)) continue;
    seen.add(dispatch.dispatchId);
    unique.push(dispatch);
  }
  const ordered = unique.sort(
    (left, right) => left.offset - right.offset || left.length - right.length
  );
  let previousEnd = 0;
  for (let index = 0; index < ordered.length; index++) {
    const dispatch = ordered[index]!;
    if (dispatch.sqlHash !== sqlHash) corrupt("Dispatch sqlHash mismatch");
    if (
      !(
        Number.isSafeInteger(dispatch.offset) &&
        Number.isSafeInteger(dispatch.length)
      ) ||
      dispatch.offset < 0 ||
      dispatch.length < 0
    )
      refuse("SQL ranges invalid");
    if (dispatch.offset + dispatch.length > bytes.length)
      refuse("SQL range exceeds blob");
    if (index === 0) {
      if (dispatch.offset !== 0) refuse("SQL ranges must start at 0");
    } else {
      const expectedOffset = previousEnd + DISPLAY_SEPARATOR.length;
      if (dispatch.offset !== expectedOffset)
        refuse(
          dispatch.offset < expectedOffset
            ? "SQL ranges overlap"
            : "SQL ranges have gap"
        );
      if (bytes[previousEnd] !== 0x0a || bytes[previousEnd + 1] !== 0x0a)
        refuse("SQL range separator must be LF+LF");
    }
    previousEnd = dispatch.offset + dispatch.length;
  }
  if (ordered.length === 0) {
    if (bytes.length === 0) return;
    refuse("Empty-dispatch SQL blob not empty");
  }
  if (previousEnd === bytes.length) return;
  if (previousEnd + 1 === bytes.length && bytes[previousEnd] === 0x0a) return;
  refuse("SQL blob has trailing bytes");
}

export function sliceDispatch(
  bytes: Uint8Array,
  dispatch: MigrationDispatchV1
): string {
  return decodeUtf8(
    bytes.subarray(dispatch.offset, dispatch.offset + dispatch.length)
  );
}

const MYSQL_DELIMITER = /^[ \t]*DELIMITER\s/im;

export function refuseMysqlDelimiter(text: string): void {
  if (MYSQL_DELIMITER.test(text)) refuse("MySQL DELIMITER unsupported");
}
