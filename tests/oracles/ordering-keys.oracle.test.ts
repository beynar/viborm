import {
  createClient,
  type VibORMClient,
  type VibORMConfig,
} from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import { type Sql, sql } from "@sql";
import type { ComputedContext as InsertValueContext } from "@src/index";
import { ordering, orderingKey } from "@src/ordering";
import { appendKey } from "@src/ordering/append";
import { between, equal, jitter, spellings } from "@src/ordering/between";
import {
  isKey,
  isKeyFormat,
  keyBetween,
  keysAfter,
  keysBetween,
  MAX_KEY_LENGTH,
} from "@src/ordering/keys";
import { type PlannedMember, placed } from "@src/ordering/placed";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import fc from "fast-check";
import { afterAll, beforeAll } from "vitest";

/**
 * Oracle Suite — `viborm/ordering` Keys, Placed Respacing, SQL Between & Append.
 *
 * Non-redundancy vs `tests/contracts/public-client/ordering-*.core.test.ts`:
 * - Pure mathematical exact-rational (`BigInt`) reference oracle over randomized
 *   shrunk sequences of appends, prepends, splits, batch-betweens, and malformed
 *   `keysAfter` inputs (verifying lexicographic === rational order isomorphism).
 * - Property-based randomized `placed()` respacing oracle across mixed fixed/
 *   movable members, multi-field identities, `asc`/`desc` + `null`/`undefined`
 *   order terms, and impossible gaps.
 * - Cross-dialect live SQLite3 vs PGlite differential oracle over arbitrary
 *   `create`/`createMany`/`move`/`rekey` sequences proving SQL `append` computes
 *   exact `max(v, -1) + 1`, SQL `between` satisfies strict order & edge guards,
 *   and `findMany` matches the pure reference list identically on both engines.
 */

// =============================================================================
// Independent Pure Exact-Rational Reference Decoder for Ordering Keys
// =============================================================================

interface Rational {
  readonly num: bigint;
  readonly den: bigint;
}

function compareRational(a: Rational, b: Rational): number {
  const lhs = a.num * b.den;
  const rhs = b.num * a.den;
  if (lhs < rhs) return -1;
  if (lhs > rhs) return 1;
  return 0;
}

/**
 * Independent reference parser & rational evaluator derived solely from the
 * key specification in `src/ordering/keys.ts` (never calls production `parse`).
 */
const DIGITS_ONLY = /^\d+$/;
const TWO_PLUS_DIGITS = /^[0-9]{2,}$/;
const JITTER_RE = /^[0-9][1-9]$/;

function decodeKeyReference(key: string): {
  readonly integer: bigint;
  readonly fraction: string;
  readonly rational: Rational;
} | null {
  if (key.length < 2 || !DIGITS_ONLY.test(key)) return null;
  const neg = key[0] === "0";
  const width = neg ? 9 - Number(key[1]) : Number(key[0]);
  if (width < 1) return null;
  const headerLen = neg ? 2 : 1;
  if (key.length < headerLen + width) return null;
  const body = key.slice(headerLen, headerLen + width);
  const fraction = key.slice(headerLen + width);
  if (fraction.endsWith("0")) return null;
  const bodyBig = BigInt(body);
  const pow = 10n ** BigInt(width);
  if (neg) {
    const maxBody = 9n * 10n ** BigInt(width - 1);
    if (bodyBig < 1n || bodyBig > maxBody) return null;
  } else if (width > 1 && body[0] === "0") {
    return null;
  }
  const integer = neg ? bodyBig - pow : bodyBig;
  if (fraction.length === 0) {
    return { integer, fraction, rational: { num: integer, den: 1n } };
  }
  const den = 10n ** BigInt(fraction.length);
  const fracNum = BigInt(fraction);
  // Key ordering places integer + 0.fraction for both positive and negative
  // integers (e.g. -1 + 0.5 = -0.5 lies strictly between -1 and 0).
  return {
    integer,
    fraction,
    rational: { num: integer * den + fracNum, den },
  };
}

// =============================================================================
// 1. Pure `src/ordering/keys.ts` Algebra & Grammar Oracle (No DB, Unclocked)
// =============================================================================

type KeyEdgeCase =
  | "grammar-boundary-corpus"
  | "keysBetween-refusals-and-overflow"
  | "keysBetween-free-integers-vs-fraction-same-and-adjacent-int"
  | "keysAfter-valid-null-negative-and-malformed-inputs";

const KEY_EDGE_CASES: readonly KeyEdgeCase[] = [
  "keysBetween-free-integers-vs-fraction-same-and-adjacent-int",
  "grammar-boundary-corpus",
  "keysBetween-refusals-and-overflow",
  "keysAfter-valid-null-negative-and-malformed-inputs",
];

function expectedKeyEdge(kind: KeyEdgeCase): unknown {
  switch (kind) {
    case "grammar-boundary-corpus":
      return {
        validResults: [true, true, true, true, true, true, true, true],
        invalidResults: [
          false,
          false,
          false,
          false,
          false,
          false,
          false,
          false,
          false,
          false,
          false,
          false,
          false,
          false,
          false,
        ],
      };
    case "keysBetween-refusals-and-overflow":
      return {
        zeroCount: "RangeError",
        negCount: "RangeError",
        floatCount: "RangeError",
        equalBounds: "RangeError",
        invertedBounds: "RangeError",
        badLower: "RangeError",
        badUpper: "RangeError",
        maxNineDigitAppendOk: true,
        maxNineDigitPrependOk: true,
        appendOverflow: "RangeError:appends",
        prependOverflow: "RangeError:prepends",
        randomSpreadAtLeast10Of20: true,
      };
    case "keysBetween-free-integers-vs-fraction-same-and-adjacent-int":
      return {
        freeIntOk: true,
        exactBoundaryUsesFraction: true,
        sameIntFractionOk: true,
        adjacentIntFractionOk: true,
        negativeFractionsOk: true,
      };
    case "keysAfter-valid-null-negative-and-malformed-inputs":
      return {
        afterNullInt: "0",
        afterValidInt: "6",
        afterNegativeInt: "0",
        afterMalformedZeroHeadInt: "0",
        afterMalformedAlphaInt: "0",
        afterMalformedTrailingZeroValidIntPrefix: "16",
        afterMalformedNonDigitBodyInt: "0",
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

oracleProperty<KeyEdgeCase, unknown>({
  id: "viborm.ordering.keys-edge-contracts",
  law: {
    statement:
      "isKeyFormat/isKey enforce the exact digit grammar and MAX_KEY_LENGTH cap, keysBetween rejects invalid counts/order/malformed bounds/10^9 overflow with RangeError and picks free integers vs fractions accurately, and keysAfter tolerates backfilled/malformed strings identically to SQL append.",
    authority: "src/ordering/keys.ts — edge & refusal contracts",
    limits:
      "Equivalent/statistical mutants in src/ordering/keys.ts: L99/L106 `random()` rejection-sampling bias guards (`wanted = span.length + 6`, `byte < 250 && digits < wanted`, `<` vs `<=` on 250), L142 `fractionsBetween` strict `<` vs `<=` precision threshold (only changes spread density while preserving strict rational order), and L213 `keysAfter` `isKeyFormat` fast-path guard (equivalent for valid positive keys because `last.slice(1, 1 + length)` extracts the identical integer part).",
  },
  owns: ["src/ordering/keys.ts"],
  histories: {
    enumerated: KEY_EDGE_CASES,
    states: [
      "grammarBoundaryCorpus",
      "refusalsAndOverflow",
      "freeIntVsFractionPlacement",
      "keysAfterMalformedTolerance",
    ],
  },
  label: (c) => c,
  model: expectedKeyEdge,
  driver: (kind, observe) => {
    try {
      if (kind === "grammar-boundary-corpus") {
        const valid = [
          "10",
          "19",
          "210",
          "1505",
          "089",
          "081",
          "0790",
          `15${"1".repeat(MAX_KEY_LENGTH - 2)}`,
        ];
        const invalid: unknown[] = [
          "",
          "1",
          "2",
          "21",
          "205",
          "150",
          "1a",
          "09",
          "091",
          "080",
          "0700",
          "0791",
          `15${"1".repeat(MAX_KEY_LENGTH - 1)}`,
          123,
          null,
        ];
        observe("result", {
          validResults: valid.map((k) => isKeyFormat(k)),
          invalidResults: invalid.map((k) => isKeyFormat(k)),
        });
        return;
      }

      if (kind === "keysBetween-refusals-and-overflow") {
        const catchErr = (fn: () => unknown): string => {
          try {
            fn();
            return "no-error";
          } catch (e) {
            if (e instanceof RangeError) {
              if (e.message.includes("appends")) return "RangeError:appends";
              if (e.message.includes("prepends")) return "RangeError:prepends";
              return "RangeError";
            }
            return e instanceof Error ? e.name : String(e);
          }
        };
        observe("result", {
          zeroCount: catchErr(() => keysBetween(null, null, 0)),
          negCount: catchErr(() => keysBetween(null, null, -1)),
          floatCount: catchErr(() => keysBetween(null, null, 1.5)),
          equalBounds: catchErr(() => keysBetween("15", "15", 1)),
          invertedBounds: catchErr(() => keysBetween("16", "15", 1)),
          badLower: catchErr(() => keysBetween("bad", null, 1)),
          badUpper: catchErr(() => keysBetween(null, "bad", 1)),
          maxNineDigitAppendOk:
            decodeKeyReference(keysBetween("9999999998", null, 1)[0]!)
              ?.integer === 999_999_999n,
          maxNineDigitPrependOk:
            decodeKeyReference(keysBetween(null, "00000000002", 1)[0]!)
              ?.integer === -999_999_999n,
          appendOverflow: catchErr(() => keysBetween("9999999999", null, 1)),
          prependOverflow: catchErr(() => keysBetween(null, "00000000001", 1)),
          randomSpreadAtLeast10Of20:
            new Set(Array.from({ length: 20 }, () => keyBetween(null, null)))
              .size >= 10,
        });
        return;
      }

      if (
        kind === "keysBetween-free-integers-vs-fraction-same-and-adjacent-int"
      ) {
        // Check same-integer tight fraction gap FIRST and fail fast before
        // cross-integer calls so a flipped `high.value === low.value` guard
        // terminates immediately instead of spinning in BigInt subtraction.
        const same = keysBetween("151", "1510001", 2);
        const sameIntFractionOk =
          same.every((k) => isKeyFormat(k)) &&
          same[0]! > "151" &&
          same[0]! < same[1]! &&
          same[1]! < "1510001";
        if (!sameIntFractionOk) {
          observe("result", {
            freeIntOk: false,
            exactBoundaryUsesFraction: false,
            sameIntFractionOk,
            adjacentIntFractionOk: false,
            negativeFractionsOk: false,
          });
          return;
        }

        // Gap 11..15 has 3 free integers (2, 3, 4); asking for 3 uses integers
        const free = keysBetween("11", "15", 3);
        const freeInts = free.map((k) => decodeKeyReference(k)?.integer);
        const freeIntOk =
          freeInts[0] === 2n &&
          freeInts[1] === 3n &&
          freeInts[2] === 4n &&
          free.every((k) => k > "11" && k < "15");

        // Gap 11..13 has only 1 free integer (2); asking for 2 uses fractions under 1
        const exact = keysBetween("11", "13", 2);
        const exactBoundaryUsesFraction =
          exact.every((k) => decodeKeyReference(k)?.integer === 1n) &&
          exact[0]! > "11" &&
          exact[0]! < exact[1]! &&
          exact[1]! < "13";

        // Adjacent integers (15..16): upper is undefined in fractionsBetween
        const adj = keysBetween("159", "16", 2);
        const adjacentIntFractionOk =
          adj.every(
            (k) => isKeyFormat(k) && decodeKeyReference(k)?.integer === 1n * 5n
          ) &&
          adj[0]! > "159" &&
          adj[0]! < adj[1]! &&
          adj[1]! < "16";

        // Negative bounds adjacent (-2..-1 -> 088..089)
        const neg = keysBetween("088", "089", 2);
        const negativeFractionsOk =
          neg.every(
            (k) => isKeyFormat(k) && decodeKeyReference(k)?.integer === -2n
          ) &&
          neg[0]! > "088" &&
          neg[0]! < neg[1]! &&
          neg[1]! < "089";

        observe("result", {
          freeIntOk,
          exactBoundaryUsesFraction,
          sameIntFractionOk,
          adjacentIntFractionOk,
          negativeFractionsOk,
        });
        return;
      }

      // keysAfter-valid-null-negative-and-malformed-inputs
      const firstInt = (last: string | null) => {
        const k = keysAfter(last, 1)[0]!;
        return decodeKeyReference(k)?.integer.toString() ?? "bad";
      };
      observe("result", {
        afterNullInt: firstInt(null),
        afterValidInt: firstInt("15"),
        afterNegativeInt: firstInt("081"),
        afterMalformedZeroHeadInt: firstInt("00"),
        afterMalformedAlphaInt: firstInt("abc"),
        // "21500" fails isKeyFormat (trailing 0 fraction), length 5 distinguishes 1+2 vs 1-2
        afterMalformedTrailingZeroValidIntPrefix: firstInt("21500"),
        afterMalformedNonDigitBodyInt: firstInt("2a5"),
      });
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_k, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `keys edge contract failed: ${String(err)}`,
        "keys edge contract matches specification"
      );
    }
    const actual = observations.find((o) => o.checkpoint === "result")?.value;
    return (
      differs(
        "result",
        "keys edge contract matches specification",
        actual,
        expected
      ) ?? pass
    );
  },
  reached: (kind, obs) => {
    if (
      obs.some((o) => o.checkpoint === "error") ||
      !obs.some((o) => o.checkpoint === "result")
    ) {
      return [];
    }
    switch (kind) {
      case "grammar-boundary-corpus":
        return ["grammarBoundaryCorpus"];
      case "keysBetween-refusals-and-overflow":
        return ["refusalsAndOverflow"];
      case "keysBetween-free-integers-vs-fraction-same-and-adjacent-int":
        return ["freeIntVsFractionPlacement"];
      case "keysAfter-valid-null-negative-and-malformed-inputs":
        return ["keysAfterMalformedTolerance"];
      default: {
        const exhaustive: never = kind;
        return exhaustive;
      }
    }
  },
  calibrations: [
    {
      name: "rejects accepting a trailing-zero key in grammar corpus",
      law: "keys edge contract matches specification",
      history: { enumerated: "grammar-boundary-corpus" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as {
                    validResults: boolean[];
                    invalidResults: boolean[];
                  }),
                  invalidResults: [true],
                },
              }
            : o
        ),
    },
  ],
});

type KeyOp =
  | { readonly kind: "append"; readonly count: number }
  | { readonly kind: "prepend"; readonly count: number }
  | {
      readonly kind: "insertAt";
      readonly posRatio: number;
      readonly count: number;
    }
  | { readonly kind: "splitFirstGap" };

interface KeySequenceHistory {
  readonly ops: readonly KeyOp[];
}

const keyOpArb: fc.Arbitrary<KeyOp> = fc.oneof(
  fc.record({
    kind: fc.constant("append" as const),
    count: fc.integer({ min: 1, max: 4 }),
  }),
  fc.record({
    kind: fc.constant("prepend" as const),
    count: fc.integer({ min: 1, max: 4 }),
  }),
  fc.record({
    kind: fc.constant("insertAt" as const),
    posRatio: fc.integer({ min: 0, max: 100 }),
    count: fc.integer({ min: 1, max: 3 }),
  }),
  fc.record({
    kind: fc.constant("splitFirstGap" as const),
  })
);

const keySequenceArb: fc.Arbitrary<KeySequenceHistory> = fc.record({
  ops: fc.array(keyOpArb, { minLength: 1, maxLength: 16 }),
});

interface KeySequenceReport {
  readonly allValidFormat: boolean;
  readonly allStrictlyAscendingLex: boolean;
  readonly allStrictlyAscendingRational: boolean;
  readonly allAppendIntegersExact: boolean;
  readonly allPrependIntegersExact: boolean;
  readonly allWithinBounds: boolean;
  readonly finalLength: number;
}

oracleProperty<KeySequenceHistory, KeySequenceReport>({
  id: "viborm.ordering.keys-sequence-algebra",
  law: {
    statement:
      "Every generated sequence of appends, prepends, mid-list batch insertions, and repeated same-gap splits produces valid ordering keys whose lexicographic order is strictly isomorphic to exact BigInt rational order and whose append/prepend integer steps follow max(v, -1)+1 and high-count.",
    authority: "src/ordering/keys.ts — fractional key grammar & placement",
    limits:
      "Fractional random jitter is nondeterministic by design; observations assert deterministic structural, integer-step, and rational-isomorphism invariants.",
  },
  owns: ["src/ordering/keys.ts"],
  histories: {
    fixed: [
      {
        name: "prepend-then-append-starts-at-zero-and-repeated-splits-stay-ordered",
        history: {
          ops: [
            { kind: "prepend", count: 3 },
            { kind: "append", count: 2 },
            { kind: "splitFirstGap" },
            { kind: "splitFirstGap" },
            { kind: "splitFirstGap" },
            { kind: "insertAt", posRatio: 50, count: 3 },
          ],
        },
      },
    ],
    arbitrary: keySequenceArb,
    fixedSeeds: [20_261_208],
    runs: 30,
    bases: 2,
    states: [
      "prependNegativeIntegers",
      "appendFromNegativeOrEmpty",
      "repeatedSameGapSplits",
      "midListBatchInsert",
    ],
    constructed: [
      {
        name: "prepend-append-repeated-splits-and-mid-batch",
        enters: [
          "prependNegativeIntegers",
          "appendFromNegativeOrEmpty",
          "repeatedSameGapSplits",
          "midListBatchInsert",
        ],
        build: () => ({
          ops: [
            { kind: "prepend", count: 3 },
            { kind: "append", count: 2 },
            { kind: "splitFirstGap" },
            { kind: "splitFirstGap" },
            { kind: "splitFirstGap" },
            { kind: "insertAt", posRatio: 50, count: 3 },
          ],
        }),
      },
    ],
  },
  model: (history) => {
    let len = 0;
    for (const op of history.ops) {
      if (
        op.kind === "append" ||
        op.kind === "prepend" ||
        op.kind === "insertAt"
      ) {
        len += op.count;
      } else {
        len += 1;
      }
    }
    return {
      allValidFormat: true,
      allStrictlyAscendingLex: true,
      allStrictlyAscendingRational: true,
      allAppendIntegersExact: true,
      allPrependIntegersExact: true,
      allWithinBounds: true,
      finalLength: len,
    };
  },
  driver: (history, observe) => {
    try {
      const list: string[] = [];
      let allAppendIntegersExact = true;
      let allPrependIntegersExact = true;
      let allWithinBounds = true;

      for (const op of history.ops) {
        if (op.kind === "append") {
          const last = list.at(-1) ?? null;
          const prevInt =
            last === null ? -1n : (decodeKeyReference(last)?.integer ?? -1n);
          const expectedBase = prevInt < 0n ? -1n : prevInt;
          const added = keysBetween(last, null, op.count);
          for (let i = 0; i < added.length; i += 1) {
            const dec = decodeKeyReference(added[i]!);
            if (!dec || dec.integer !== expectedBase + BigInt(i + 1)) {
              allAppendIntegersExact = false;
            }
            if (last !== null && !(last < added[i]!)) {
              allWithinBounds = false;
            }
          }
          list.push(...added);
        } else if (op.kind === "prepend") {
          const first = list[0] ?? null;
          const added = keysBetween(null, first, op.count);
          if (first !== null) {
            const highInt = decodeKeyReference(first)?.integer ?? 0n;
            for (let i = 0; i < added.length; i += 1) {
              const dec = decodeKeyReference(added[i]!);
              const expectedInt = highInt - BigInt(op.count) + BigInt(i);
              if (!dec || dec.integer !== expectedInt) {
                allPrependIntegersExact = false;
              }
              if (!(added[i]! < first)) {
                allWithinBounds = false;
              }
            }
          }
          list.unshift(...added);
        } else if (op.kind === "insertAt") {
          const idx = list.length === 0 ? 0 : op.posRatio % (list.length + 1);
          const lo = idx > 0 ? list[idx - 1]! : null;
          const hi = idx < list.length ? list[idx]! : null;
          const added =
            op.count === 1
              ? [keyBetween(lo, hi)]
              : keysBetween(lo, hi, op.count);
          for (const k of added) {
            if (lo !== null && !(lo < k)) allWithinBounds = false;
            if (hi !== null && !(k < hi)) allWithinBounds = false;
          }
          list.splice(idx, 0, ...added);
        } else {
          // splitFirstGap: always split between list[0] and list[1] if present
          const lo = list[0] ?? null;
          const hi = list[1] ?? null;
          const k = keyBetween(lo, hi);
          if (lo !== null && !(lo < k)) allWithinBounds = false;
          if (hi !== null && !(k < hi)) allWithinBounds = false;
          list.splice(list.length > 0 ? 1 : 0, 0, k);
        }
      }

      const decoded = list.map((k) => decodeKeyReference(k));
      const allValidFormat = list.every(
        (k, i) => isKeyFormat(k) && isKey(k) && decoded[i] !== null
      );
      const allStrictlyAscendingLex = list.every(
        (k, i) => i === 0 || list[i - 1]! < k
      );
      const allStrictlyAscendingRational = decoded.every(
        (d, i) =>
          d !== null &&
          (i === 0 ||
            (decoded[i - 1] !== null &&
              compareRational(decoded[i - 1]!.rational, d.rational) < 0))
      );

      observe("report", {
        allValidFormat,
        allStrictlyAscendingLex,
        allStrictlyAscendingRational,
        allAppendIntegersExact,
        allPrependIntegersExact,
        allWithinBounds,
        finalLength: list.length,
      } satisfies KeySequenceReport);
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_h, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `keys sequence threw unexpectedly: ${String(err)}`,
        "keys sequence satisfies rational order isomorphism"
      );
    }
    const actual = observations.find((o) => o.checkpoint === "report")?.value;
    return (
      differs(
        "report",
        "keys sequence satisfies rational order isomorphism",
        actual,
        expected
      ) ?? pass
    );
  },
  reached: (history, obs) => {
    const report = obs.find((o) => o.checkpoint === "report")?.value as
      | KeySequenceReport
      | undefined;
    if (
      !(
        report?.allValidFormat &&
        report.allStrictlyAscendingLex &&
        report.allStrictlyAscendingRational
      )
    ) {
      return [];
    }
    const hit: string[] = [];
    if (history.ops.some((op) => op.kind === "prepend")) {
      hit.push("prependNegativeIntegers");
    }
    if (history.ops.some((op) => op.kind === "append")) {
      hit.push("appendFromNegativeOrEmpty");
    }
    if (history.ops.filter((op) => op.kind === "splitFirstGap").length >= 2) {
      hit.push("repeatedSameGapSplits");
    }
    if (history.ops.some((op) => op.kind === "insertAt" && op.count >= 2)) {
      hit.push("midListBatchInsert");
    }
    return hit;
  },
  calibrations: [
    {
      name: "rejects violated rational order isomorphism",
      law: "keys sequence satisfies rational order isomorphism",
      history: {
        fixed:
          "prepend-then-append-starts-at-zero-and-repeated-splits-stay-ordered",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "report"
            ? {
                ...o,
                value: {
                  ...(o.value as KeySequenceReport),
                  allStrictlyAscendingRational: false,
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 2. Pure `src/ordering/placed.ts` Respacing Oracle (No DB, Unclocked)
// =============================================================================

interface PlacedHistory {
  readonly ways: readonly ("asc" | "desc")[];
  readonly members: readonly {
    readonly id1: string;
    readonly id2: number;
    readonly key: string | null;
    readonly o0: number | null;
    readonly o1: string | null;
    readonly movable: boolean;
  }[];
}

const placedMemberArb = fc.record({
  id1: fc.constantFrom("a", "b", "c", "d", "e"),
  id2: fc.integer({ min: 1, max: 3 }),
  key: fc.constantFrom("10", "12", "15", "19", "089", "bad", null),
  o0: fc.oneof(fc.integer({ min: 1, max: 5 }), fc.constant(null)),
  o1: fc.constantFrom("x", "y", null),
  movable: fc.boolean(),
});

const placedHistoryArb: fc.Arbitrary<PlacedHistory> = fc.record({
  ways: fc.array(fc.constantFrom("asc" as const, "desc" as const), {
    minLength: 0,
    maxLength: 2,
  }),
  members: fc.array(placedMemberArb, { minLength: 1, maxLength: 8 }),
});

function refCmp(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  return (a as number | string) < (b as number | string) ? -1 : 1;
}

interface PlacedExpectation {
  readonly fixedSlotsAllNull: boolean;
  readonly movableResultCount: number;
  readonly shortKeysWhenNoBounds: readonly string[] | null;
  readonly expectedNullSlots: readonly number[];
  readonly movableOrderMatchesSpec: boolean;
  readonly nonNullKeysValidAndBetweenBounds: boolean;
}

function placementSlots(history: PlacedHistory) {
  const indexed = history.members.map((m, at) => ({ m, at }));
  const sorted = [...indexed].sort((a, b) => {
    const k = refCmp(a.m.key, b.m.key);
    if (k !== 0) return k;
    const i1 = refCmp(a.m.id1, b.m.id1);
    if (i1 !== 0) return i1;
    return refCmp(a.m.id2, b.m.id2);
  });
  const isBound = (m: PlacedHistory["members"][number]) =>
    !m.movable && typeof m.key === "string" && TWO_PLUS_DIGITS.test(m.key);
  const anyBound = sorted.some((e) => isBound(e.m));

  // Determine which movable slots can or cannot receive keys (impossible gaps
  // occur when two fixed bounds have equal/unordered/malformed keys).
  const slots: {
    lower: string | null;
    upper: string | null;
    feasible: boolean;
  }[] = [];
  const shortKeys: string[] = [];
  let lower: string | null = null;
  let count = 0;
  const close = (upper: string | null) => {
    if (count === 0) return;
    const low = lower === null ? null : decodeKeyReference(lower);
    const high = upper === null ? null : decodeKeyReference(upper);
    // Closed gaps admit arbitrarily fine fractions. Open ends must fit the
    // requested run of whole integers in the nine-digit domain.
    const feasible =
      (lower === null || low !== null) &&
      (upper === null || high !== null) &&
      (low && high
        ? compareRational(low.rational, high.rational) < 0
        : high
          ? high.integer - BigInt(count) > -1_000_000_000n
          : (low?.integer ?? -1n) + BigInt(count) < 1_000_000_000n);
    for (let i = 0; i < count; i += 1) slots.push({ lower, upper, feasible });
  };
  for (const e of sorted) {
    if (isBound(e.m)) {
      close(e.m.key as string);
      count = 0;
      lower = e.m.key as string;
    } else if (e.m.movable) {
      count += 1;
      if (!anyBound) {
        const idx = shortKeys.length;
        shortKeys.push(`${String(idx).length}${idx}`);
        slots.push({ lower: null, upper: null, feasible: true });
      }
    }
  }
  if (anyBound) close(null);

  const picked = sorted
    .filter((e) => e.m.movable)
    .sort((a, b) => {
      const aOrd = [a.m.o0, a.m.o1];
      const bOrd = [b.m.o0, b.m.o1];
      for (let i = 0; i < history.ways.length; i += 1) {
        const c = refCmp(aOrd[i], bOrd[i]);
        if (c !== 0) return history.ways[i] === "desc" ? -c : c;
      }
      return 0;
    });

  return { picked, slots, shortKeys, anyBound };
}

function modelPlaced(history: PlacedHistory): PlacedExpectation {
  const { picked, slots, shortKeys, anyBound } = placementSlots(history);
  const expectedNullSlots: number[] = [];
  for (let i = 0; i < history.members.length; i += 1) {
    if (!history.members[i]!.movable) expectedNullSlots.push(i);
  }
  for (let slot = 0; slot < picked.length; slot += 1) {
    if (!slots[slot]!.feasible) expectedNullSlots.push(picked[slot]!.at);
  }
  expectedNullSlots.sort((a, b) => a - b);

  return {
    fixedSlotsAllNull: true,
    movableResultCount: picked.length,
    shortKeysWhenNoBounds: anyBound
      ? null
      : (() => {
          const arr = new Array<string>(history.members.length).fill("");
          for (let sIdx = 0; sIdx < picked.length; sIdx += 1) {
            arr[picked[sIdx]!.at] = shortKeys[sIdx]!;
          }
          return arr;
        })(),
    expectedNullSlots,
    movableOrderMatchesSpec: true,
    nonNullKeysValidAndBetweenBounds: true,
  };
}

oracleProperty<PlacedHistory, PlacedExpectation>({
  id: "viborm.ordering.placed-respacing",
  law: {
    statement:
      "placed() preserves every fixed member as null, assigns deterministic short keys when no fixed digit bound exists, orders movable members stably by ways (nulls last, multi-field identity tie-break), places keys strictly between surrounding fixed bounds, and emits null for impossible fixed-bound gaps.",
    authority: "src/ordering/placed.ts — list respacing contract",
    limits:
      "Fractional keys between fixed bounds carry random jitter; observations assert deterministic slot assignment, null placement, order stability, and strict bound containment. Equivalent/extra-work mutants in src/ordering/placed.ts: L24 `a < b` -> `a <= b` (guarded by L20 `a === b`), L58 `if (count === 0) return` -> `false` (`keysBetween(..., 0)` throws inside try/catch and pushes empty array), L73 `else if (entry.member.movable)` -> `true` (only affects non-bound non-movable rows excluded from `picked`), L79 `if (anyBound) close(null)` -> `true` (extra tail pushes never indexed by `picked`), and L91 `return 0` -> `undefined` (ECMAScript Array.prototype.sort coerces undefined comparator return to 0).",
  },
  owns: ["src/ordering/placed.ts"],
  histories: {
    fixed: [
      {
        name: "all-movable-short-keys-with-desc-and-nulls-last",
        history: {
          ways: ["desc", "asc"],
          members: [
            { id1: "b", id2: 2, key: "12", o0: null, o1: "x", movable: true },
            { id1: "a", id2: 1, key: "12", o0: 1, o1: "y", movable: true },
            { id1: "a", id2: 2, key: "10", o0: 2, o1: "x", movable: true },
            { id1: "a", id2: 1, key: "10", o0: 2, o1: "x", movable: true },
          ],
        },
      },
      {
        name: "multi-term-tiebreak-and-stable-equal-order",
        history: {
          ways: ["asc", "asc"],
          members: [
            // o0 ties (all 1), o1 ("y" at earlier key "10" vs "x" at later key "15") must invert order!
            { id1: "a", id2: 1, key: "10", o0: 1, o1: "y", movable: true },
            { id1: "b", id2: 1, key: "15", o0: 1, o1: "x", movable: true },
            { id1: "c", id2: 1, key: "12", o0: 1, o1: "x", movable: true },
          ],
        },
      },
      {
        name: "tied-fixed-bounds-yield-null-for-impossible-gap-and-keep-valid-gaps",
        history: {
          ways: ["asc"],
          members: [
            { id1: "a", id2: 1, key: "15", o0: 1, o1: null, movable: false },
            { id1: "b", id2: 1, key: "15", o0: 2, o1: null, movable: true },
            { id1: "c", id2: 1, key: "15", o0: 3, o1: null, movable: false },
            { id1: "d", id2: 1, key: "19", o0: 4, o1: null, movable: true },
            { id1: "e", id2: 1, key: "bad", o0: 5, o1: null, movable: false },
          ],
        },
      },
      {
        name: "null-key-sorts-after-non-null-key-in-current-order",
        history: {
          ways: [],
          members: [
            { id1: "a", id2: 1, key: null, o0: 1, o1: null, movable: true },
            { id1: "b", id2: 1, key: "12", o0: 2, o1: null, movable: false },
            { id1: "c", id2: 1, key: "10", o0: 3, o1: null, movable: true },
          ],
        },
      },
    ],
    arbitrary: placedHistoryArb,
    fixedSeeds: [20_261_208],
    runs: 30,
    bases: 2,
    states: [
      "allMovableShortKeys",
      "boundedMovablePlacement",
      "impossibleGapEmitsNull",
      "descWithNullOrder",
    ],
    constructed: [
      {
        name: "all-movable-desc-with-null-order",
        enters: ["allMovableShortKeys", "descWithNullOrder"],
        build: () => ({
          ways: ["desc", "asc"],
          members: [
            { id1: "b", id2: 2, key: "12", o0: null, o1: "x", movable: true },
            { id1: "a", id2: 1, key: "12", o0: 1, o1: "y", movable: true },
            { id1: "a", id2: 2, key: "10", o0: 2, o1: "x", movable: true },
          ],
        }),
      },
      {
        name: "bounded-placement-and-impossible-tied-gap",
        enters: ["boundedMovablePlacement", "impossibleGapEmitsNull"],
        build: () => ({
          ways: ["asc"],
          members: [
            { id1: "a", id2: 1, key: "15", o0: 1, o1: null, movable: false },
            { id1: "b", id2: 1, key: "15", o0: 2, o1: null, movable: true },
            { id1: "c", id2: 1, key: "15", o0: 3, o1: null, movable: false },
            { id1: "d", id2: 1, key: "19", o0: 4, o1: null, movable: true },
          ],
        }),
      },
    ],
  },
  model: modelPlaced,
  driver: (history, observe) => {
    try {
      const members: PlannedMember[] = history.members.map((m) => ({
        key: m.key,
        identity: [m.id1, m.id2],
        order: [m.o0, m.o1],
        movable: m.movable,
      }));
      const result = placed(members, history.ways);
      const { picked, slots, anyBound } = placementSlots(history);
      const fixedSlotsAllNull = history.members.every(
        (m, i) => m.movable || result[i] === null
      );
      const expectedNullSlots = result
        .map((k, i) => (k === null ? i : -1))
        .filter((i) => i >= 0);

      const assignedInOrder = picked
        .map((e) => result[e.at]!)
        .filter((k): k is string => k !== null);
      const movableOrderMatchesSpec = assignedInOrder.every(
        (k, i) => i === 0 || assignedInOrder[i - 1]! < k
      );
      const nonNullKeysValidAndBetweenBounds = picked.every(({ at }, slot) => {
        const key = result[at];
        const { lower, upper } = slots[slot]!;
        return (
          key === null ||
          (typeof key === "string" &&
            key.length <= 64 &&
            decodeKeyReference(key) !== null &&
            (lower === null || lower < key) &&
            (upper === null || key < upper))
        );
      });

      observe("report", {
        fixedSlotsAllNull,
        movableResultCount: picked.length,
        shortKeysWhenNoBounds: anyBound ? null : result.map((k) => k ?? ""),
        expectedNullSlots,
        movableOrderMatchesSpec,
        nonNullKeysValidAndBetweenBounds,
      } satisfies PlacedExpectation);
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_h, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `placed() threw unexpectedly: ${String(err)}`,
        "placed() matches respacing contract"
      );
    }
    const actual = observations.find((o) => o.checkpoint === "report")?.value;
    return (
      differs(
        "report",
        "placed() matches respacing contract",
        actual,
        expected
      ) ?? pass
    );
  },
  reached: (history, obs) => {
    const report = obs.find((o) => o.checkpoint === "report")?.value as
      | PlacedExpectation
      | undefined;
    if (!(report?.fixedSlotsAllNull && report.movableOrderMatchesSpec)) {
      return [];
    }
    const hit: string[] = [];
    if (
      report.shortKeysWhenNoBounds !== null &&
      report.movableResultCount > 0
    ) {
      hit.push("allMovableShortKeys");
    }
    const fixedCount = history.members.filter((m) => !m.movable).length;
    if (
      report.shortKeysWhenNoBounds === null &&
      report.movableResultCount > 0 &&
      report.expectedNullSlots.length < history.members.length
    ) {
      hit.push("boundedMovablePlacement");
    }
    if (report.expectedNullSlots.length > fixedCount) {
      hit.push("impossibleGapEmitsNull");
    }
    if (
      history.ways.includes("desc") &&
      history.members.some((m) => m.movable && (m.o0 === null || m.o1 === null))
    ) {
      hit.push("descWithNullOrder");
    }
    return hit;
  },
  calibrations: [
    {
      name: "rejects mutating a fixed member slot",
      law: "placed() matches respacing contract",
      history: {
        fixed:
          "tied-fixed-bounds-yield-null-for-impossible-gap-and-keep-valid-gaps",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "report"
            ? {
                ...o,
                value: {
                  ...(o.value as PlacedExpectation),
                  fixedSlotsAllNull: false,
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 3. Live SQLite3 vs PGlite Differential Oracle for `between.ts` & `append.ts`
// =============================================================================

const itemModel = s.model({
  id: s.string().id(),
  groupId: s.string().nullable(),
  rank: s.string().schema(orderingKey),
  label: s.string(),
});

const orderingSchema = { item: itemModel };
type OrderingClient = VibORMClient<VibORMConfig<typeof orderingSchema>>;
type SqlDialect = "sqlite3" | "pglite";

let pgliteInstance: ReturnType<typeof openTestPGlite>;
let pgDriver: PGliteDriver | undefined;
let sqliteDriver: SQLite3Driver | undefined;
let liveClients: Record<SqlDialect, OrderingClient> | undefined;

beforeAll(() => {
  pgliteInstance = openTestPGlite();
});

afterAll(async () => {
  await sqliteDriver?.disconnect();
  await pgDriver?.disconnect();
});

async function ensureLiveClients(): Promise<
  Record<SqlDialect, OrderingClient>
> {
  if (liveClients) return liveClients;
  pgDriver = new PGliteDriver({ client: pgliteInstance });
  sqliteDriver = new SQLite3Driver();
  const pgBase = createClient({ schema: orderingSchema, driver: pgDriver });
  const sqBase = createClient({ schema: orderingSchema, driver: sqliteDriver });
  await push(pgBase);
  await push(sqBase);
  liveClients = { sqlite3: sqBase, pglite: pgBase };
  return liveClients;
}

type ListAction =
  | {
      readonly kind: "append";
      readonly group: string | null;
      readonly label: string;
    }
  | {
      readonly kind: "moveFirst";
      readonly idIdx: number;
      readonly targetGroup: string | null;
    }
  | {
      readonly kind: "moveLast";
      readonly idIdx: number;
      readonly targetGroup: string | null;
    }
  | {
      readonly kind: "moveBefore";
      readonly idIdx: number;
      readonly anchorIdx: number;
    }
  | {
      readonly kind: "moveAfter";
      readonly idIdx: number;
      readonly anchorIdx: number;
    }
  | { readonly kind: "rekey"; readonly group: string | null };

interface LiveOrderingHistory {
  readonly actions: readonly ListAction[];
}

const GROUPS = ["g1", "g2", null] as const;

const listActionArb: fc.Arbitrary<ListAction> = fc.oneof(
  fc.record({
    kind: fc.constant("append" as const),
    group: fc.constantFrom(...GROUPS),
    label: fc.constantFrom("a", "b", "c", "d"),
  }),
  fc.record({
    kind: fc.constant("moveFirst" as const),
    idIdx: fc.integer({ min: 0, max: 5 }),
    targetGroup: fc.constantFrom(...GROUPS),
  }),
  fc.record({
    kind: fc.constant("moveLast" as const),
    idIdx: fc.integer({ min: 0, max: 5 }),
    targetGroup: fc.constantFrom(...GROUPS),
  }),
  fc.record({
    kind: fc.constant("moveBefore" as const),
    idIdx: fc.integer({ min: 0, max: 5 }),
    anchorIdx: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({
    kind: fc.constant("moveAfter" as const),
    idIdx: fc.integer({ min: 0, max: 5 }),
    anchorIdx: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({
    kind: fc.constant("rekey" as const),
    group: fc.constantFrom(...GROUPS),
  })
);

const liveOrderingHistoryArb: fc.Arbitrary<LiveOrderingHistory> = fc.record({
  actions: fc.array(listActionArb, { minLength: 2, maxLength: 12 }),
});

interface LiveOrderingSnapshot {
  readonly groups: Record<string, readonly string[]>;
  readonly allKeysValid: boolean;
  readonly allStrictlyAscendingPerGroup: boolean;
  readonly allAppendIntsMatchMaxPlusOne: boolean;
}

function groupKey(g: string | null): string {
  return g === null ? "__null__" : g;
}

function modelLiveOrdering(history: LiveOrderingHistory): LiveOrderingSnapshot {
  const lists = new Map<string, string[]>([
    ["g1", []],
    ["g2", []],
    ["__null__", []],
  ]);
  const createdIds: string[] = [];
  const locate = (id: string): { gk: string; idx: number } => {
    for (const [gk, arr] of lists) {
      const idx = arr.indexOf(id);
      if (idx >= 0) return { gk, idx };
    }
    throw new Error(`missing id ${id}`);
  };

  for (const act of history.actions) {
    if (act.kind === "append") {
      const id = `r${createdIds.length}`;
      createdIds.push(id);
      lists.get(groupKey(act.group))!.push(id);
      continue;
    }
    if (act.kind === "rekey") {
      // rekey without orderBy preserves the current list order.
      continue;
    }
    if (createdIds.length === 0) continue;
    const id = createdIds[act.idIdx % createdIds.length]!;
    if (act.kind === "moveFirst" || act.kind === "moveLast") {
      const cur = locate(id);
      lists.get(cur.gk)!.splice(cur.idx, 1);
      const dst = lists.get(groupKey(act.targetGroup))!;
      if (act.kind === "moveFirst") dst.unshift(id);
      else dst.push(id);
      continue;
    }
    const anchor = createdIds[act.anchorIdx % createdIds.length]!;
    if (anchor === id) continue;
    const cur = locate(id);
    lists.get(cur.gk)!.splice(cur.idx, 1);
    const anc = locate(anchor);
    const dst = lists.get(anc.gk)!;
    dst.splice(act.kind === "moveBefore" ? anc.idx : anc.idx + 1, 0, id);
  }

  return {
    groups: {
      __null__: lists.get("__null__")!,
      g1: lists.get("g1")!,
      g2: lists.get("g2")!,
    },
    allKeysValid: true,
    allStrictlyAscendingPerGroup: true,
    allAppendIntsMatchMaxPlusOne: true,
  };
}

oracleProperty<LiveOrderingHistory, LiveOrderingSnapshot>({
  id: "viborm.ordering.live-sql-differential",
  law: {
    statement:
      "Arbitrary sequences of append creates, cross-group and intra-group moves (first/last/before/after), and rekey operations produce identical defaultOrder lists matching a pure reference list on both SQLite3 and PGlite, with valid strictly ascending keys and SQL append integer steps equal to max(v, -1) + 1.",
    authority:
      "src/ordering/append.ts & src/ordering/between.ts — SQL append & move contracts",
    limits:
      "Runs live on SQLite3 and PGlite (1 shared PGlite instance); MySQL/SurrealDB SQL generation branches are verified by the companion SQL expression oracle.",
  },
  owns: ["src/ordering/append.ts", "src/ordering/between.ts"],
  histories: {
    fixed: [
      {
        name: "append-null-and-named-groups-then-move-across-and-rekey",
        history: {
          actions: [
            { kind: "append", group: "g1", label: "a" },
            { kind: "append", group: "g1", label: "b" },
            { kind: "append", group: null, label: "c" },
            { kind: "moveFirst", idIdx: 1, targetGroup: "g1" },
            { kind: "moveAfter", idIdx: 2, anchorIdx: 1 },
            { kind: "moveBefore", idIdx: 0, anchorIdx: 2 },
            { kind: "moveLast", idIdx: 1, targetGroup: null },
            { kind: "rekey", group: "g1" },
          ],
        },
      },
    ],
    arbitrary: liveOrderingHistoryArb,
    fixedSeeds: [20_261_208],
    runs: 15,
    bases: 2,
    states: [
      "nullAndNamedGroups",
      "crossGroupMove",
      "anchorBeforeAndAfter",
      "rekeyPreservesOrder",
    ],
    constructed: [
      {
        name: "null-and-named-groups-cross-move-anchors-and-rekey",
        enters: [
          "nullAndNamedGroups",
          "crossGroupMove",
          "anchorBeforeAndAfter",
          "rekeyPreservesOrder",
        ],
        build: () => ({
          actions: [
            { kind: "append", group: "g1", label: "a" },
            { kind: "append", group: "g1", label: "b" },
            { kind: "append", group: null, label: "c" },
            { kind: "moveFirst", idIdx: 1, targetGroup: "g1" },
            { kind: "moveAfter", idIdx: 2, anchorIdx: 1 },
            { kind: "moveBefore", idIdx: 0, anchorIdx: 2 },
            { kind: "moveLast", idIdx: 1, targetGroup: null },
            { kind: "rekey", group: "g1" },
          ],
        }),
      },
    ],
  },
  model: modelLiveOrdering,
  driver: async (history, observe) => {
    try {
      const clients = await ensureLiveClients();
      for (const dialect of ["sqlite3", "pglite"] as const) {
        const base = clients[dialect];
        await base.item.deleteMany();
        // Construct extension inside driver for 0 setup-error in oracle-gaps.
        const db = base.$extends(
          ordering({ item: { key: "rank", within: ["groupId"] } })
        ) as unknown as {
          item: {
            create(args: object): Promise<{ id: string; rank: string }>;
            findMany(
              args?: object
            ): Promise<{ id: string; groupId: string | null; rank: string }[]>;
            move(args: object): Promise<{ id: string; rank: string }>;
            rekey(args?: object): Promise<{ count: number }>;
          };
        };

        const createdIds: string[] = [];
        const groups = new Map<string, string | null>();
        let allAppendIntsMatchMaxPlusOne = true;

        for (const act of history.actions) {
          if (act.kind === "append") {
            const existing = await db.item.findMany({
              where: { groupId: act.group },
            });
            const lastRank = existing.at(-1)?.rank ?? null;
            const prevInt =
              lastRank === null
                ? -1n
                : (decodeKeyReference(lastRank)?.integer ?? -1n);
            const expectedInt = (prevInt < 0n ? -1n : prevInt) + 1n;

            const id = `r${createdIds.length}`;
            createdIds.push(id);
            groups.set(id, act.group);
            const created = await db.item.create({
              data: { id, groupId: act.group, label: act.label },
            });
            const gotInt = decodeKeyReference(created.rank)?.integer;
            if (gotInt !== expectedInt) {
              allAppendIntsMatchMaxPlusOne = false;
            }
            continue;
          }
          if (act.kind === "rekey") {
            await db.item.rekey({ where: { groupId: act.group } });
            continue;
          }
          if (createdIds.length === 0) continue;
          const id = createdIds[act.idIdx % createdIds.length]!;
          let destination: string | null;
          if (act.kind === "moveFirst" || act.kind === "moveLast") {
            destination = act.targetGroup;
            await db.item.move({
              where: { id },
              [act.kind === "moveFirst" ? "first" : "last"]: true,
              to: { groupId: destination },
            });
          } else {
            const anchor = createdIds[act.anchorIdx % createdIds.length]!;
            if (anchor === id) continue;
            destination = groups.get(anchor)!;
            await db.item.move({
              where: { id },
              [act.kind === "moveBefore" ? "before" : "after"]: { id: anchor },
            });
            observe("move", act.kind);
          }
          if (groups.get(id) !== destination) observe("move", "crossGroupMove");
          groups.set(id, destination);
        }

        const groupsOut: Record<string, string[]> = {
          __null__: [],
          g1: [],
          g2: [],
        };
        let allKeysValid = true;
        let allStrictlyAscendingPerGroup = true;
        for (const g of GROUPS) {
          const rows = await db.item.findMany({ where: { groupId: g } });
          groupsOut[groupKey(g)] = rows.map((r) => r.id);
          for (let i = 0; i < rows.length; i += 1) {
            const rank = rows[i]!.rank;
            if (!isKeyFormat(rank)) allKeysValid = false;
            if (i > 0 && !(rows[i - 1]!.rank < rank)) {
              allStrictlyAscendingPerGroup = false;
            }
          }
        }

        observe(dialect, {
          groups: groupsOut,
          allKeysValid,
          allStrictlyAscendingPerGroup,
          allAppendIntsMatchMaxPlusOne,
        } satisfies LiveOrderingSnapshot);
      }
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_h, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `live ordering threw unexpectedly: ${String(err)}`,
        "live ordering matches reference list"
      );
    }
    for (const dialect of ["sqlite3", "pglite"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} live ordering matches reference list`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  reached: (history, obs) => {
    const pg = obs.find((o) => o.checkpoint === "pglite")?.value as
      | LiveOrderingSnapshot
      | undefined;
    const sq = obs.find((o) => o.checkpoint === "sqlite3")?.value as
      | LiveOrderingSnapshot
      | undefined;
    if (!(pg?.allKeysValid && sq?.allKeysValid)) return [];
    const hit: string[] = [];
    if (
      (pg.groups.__null__?.length ?? 0) > 0 &&
      ((pg.groups.g1?.length ?? 0) > 0 || (pg.groups.g2?.length ?? 0) > 0)
    ) {
      hit.push("nullAndNamedGroups");
    }
    const moves = new Set(
      obs.filter((o) => o.checkpoint === "move").map((o) => o.value)
    );
    if (moves.has("crossGroupMove")) hit.push("crossGroupMove");
    if (moves.has("moveBefore") && moves.has("moveAfter")) {
      hit.push("anchorBeforeAndAfter");
    }
    if (history.actions.some((a) => a.kind === "rekey")) {
      hit.push("rekeyPreservesOrder");
    }
    return hit;
  },
  calibrations: [
    {
      name: "rejects out-of-order list on pglite",
      law: "pglite live ordering matches reference list",
      history: {
        fixed: "append-null-and-named-groups-then-move-across-and-rekey",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(o.value as LiveOrderingSnapshot),
                  allStrictlyAscendingPerGroup: false,
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 4. SQL `between.ts` & `append.ts` Dialect-Path & Edge-Case Oracle
// =============================================================================

type SqlHelperCase =
  | "between-sql-live-pg-and-sqlite-all-branches"
  | "between-mysql-spelling-and-equal-and-jitter"
  | "appendKey-all-dialects-grouping-bigint-and-sql-identity";

const SQL_HELPER_CASES: readonly SqlHelperCase[] = [
  "between-sql-live-pg-and-sqlite-all-branches",
  "between-mysql-spelling-and-equal-and-jitter",
  "appendKey-all-dialects-grouping-bigint-and-sql-identity",
];

function expectedSqlHelper(kind: SqlHelperCase): unknown {
  switch (kind) {
    case "between-sql-live-pg-and-sqlite-all-branches":
      return {
        bothNull: "1053",
        afterNeg: "1053",
        afterPos: "1653",
        beforePos: "1453",
        beforeZero: "08953",
        beforeNeg: "08853",
        freeIntGap: "1253",
        prefixGapWithZeros: "150053",
        prefixGapPlain: "15053",
        prefixOnlyZerosReturnsNull: null,
        nonPrefixAdjacentInt: "1553",
        tiedReturnsNull: null,
        invertedReturnsNull: null,
        malformedLoReturnsNull: null,
        malformedHiReturnsNull: null,
        malformedNegZeroBodyReturnsNull: null,
        malformedNegOverflowBodyReturnsNull: null,
        malformedLeadingZeroPosReturnsNull: null,
        malformedTrailingZeroReturnsNull: null,
        requiredLowerMissingReturnsNull: null,
        requiredUpperMissingReturnsNull: null,
        pastMaxKeyLengthReturnsNull: null,
        pastMaxIntReturnsNull: null,
        pastMinIntReturnsNull: null,
      };
    case "between-mysql-spelling-and-equal-and-jitter":
      return {
        mysqlContainsBinaryLt: true,
        mysqlContainsRegexp: true,
        mysqlContainsLpad: true,
        mysqlContainsTrimLeading: true,
        mysqlContainsConcat: true,
        mysqlNoUndefined: true,
        mysqlSameNullSafe: true,
        sqliteSqlJitterWorks: "1253",
        equalNullUsesNothing: true,
        equalValueUsesEq: true,
        jitterAllValidTwoDigitsNonZeroLast: true,
        jitterSpreadAtLeast8Of30: true,
        jitterSecondDigitSpreadAtLeast3Of30: true,
      };
    case "appendKey-all-dialects-grouping-bigint-and-sql-identity":
      return {
        pgGroupedStepsOk: true,
        sqliteGroupedStepsOk: true,
        mysqlNoReadExpressionOk: true,
        mysqlReadPathCount: 1,
        mysqlReadSqlValid: true,
        mysqlReadKeysValid: true,
        mysqlReadKey0Int: "6",
        mysqlReadKey1Int: "0",
        mysqlReadKey2Int: "7",
        mysqlEmptyAnswerInt: "0",
        surrealReadCount: 2,
        surrealSqlValid: true,
        surrealKeysValid: true,
        surrealKey0Int: "4",
        surrealKey1Int: "0",
        bigintAndSqlObjectGroupedSeparately: true,
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

oracleProperty<SqlHelperCase, unknown>({
  id: "viborm.ordering.sql-helpers-contract",
  law: {
    statement:
      "SQL between() on live PGlite and SQLite3 matches every branch of the key grammar (open ends, negative encoding, free integer gaps, prefix zero-padding, malformed/tied/inverted/overflow/required-missing NULL guards), MySQL spellings emit valid dialect syntax, jitter() emits two digits ending non-zero, and appendKey groups rows accurately across all 4 dialects including bigint and SQL-object group values.",
    authority:
      "src/ordering/between.ts & src/ordering/append.ts — dialect SQL helper contracts",
    limits:
      "MySQL and SurrealDB SQL expressions are verified structurally and via stubbed read callbacks; live MySQL/SurrealDB servers are outside credential-free scope. Classified equivalent/statistical mutants: between.ts L103 `fence: sql.empty` -> omitted (sql tag renders both as empty), L175 `typeof jitter === 'string'` -> `!==` (sql tag binds string or embeds Sql identically), L187 `NOT (s.lt(lo, hi))` -> `undefined` (outer guard L192 still enforces `lo < k < hi` and returns NULL for inverted/tied bounds), L189 `s.trimZeros(rest) = ''` -> `undefined` (outer guard L192 rejects key when `rest` is all zeros), L199-201 `jitter()` rejection bias (`< 250` vs `<= 250`) and `?? 5` fallbacks (probability < 10^-12); append.ts L43 `identity()` primitive fast-path (`value === null || typeof value !== 'object'`, equivalent because Map already keys primitives uniquely).",
  },
  owns: ["src/ordering/between.ts", "src/ordering/append.ts"],
  histories: {
    enumerated: SQL_HELPER_CASES,
    states: [
      "liveSqlBetweenAllBranches",
      "mysqlSpellingAndJitter",
      "appendKeyAllDialects",
    ],
  },
  label: (c) => c,
  model: expectedSqlHelper,
  driver: async (kind, observe) => {
    try {
      if (kind === "between-sql-live-pg-and-sqlite-all-branches") {
        const clients = await ensureLiveClients();
        const evalBetween = async (
          dialect: SqlDialect,
          lo: string | null,
          hi: string | null,
          required?: "lower" | "upper"
        ): Promise<string | null> => {
          const sp =
            dialect === "pglite" ? spellings.postgresql : spellings.sqlite;
          const loSql =
            lo === null
              ? dialect === "pglite"
                ? sql`CAST(NULL AS TEXT)`
                : sql`NULL`
              : sql`${lo}`;
          const hiSql =
            hi === null
              ? dialect === "pglite"
                ? sql`CAST(NULL AS TEXT)`
                : sql`NULL`
              : sql`${hi}`;
          const expr = between(sp, loSql, hiSql, "53", required);
          const query = sql`SELECT ${expr} AS k`;
          const rows = (await clients[dialect].$queryRaw(query)) as {
            k: string | null;
          }[];
          return rows[0]?.k ?? null;
        };

        const longLo = `15${"1".repeat(MAX_KEY_LENGTH - 2)}`;
        const longHi = `15${"1".repeat(MAX_KEY_LENGTH - 3)}2`;

        for (const dialect of ["sqlite3", "pglite"] as const) {
          observe(dialect, {
            bothNull: await evalBetween(dialect, null, null),
            afterNeg: await evalBetween(dialect, "081", null),
            afterPos: await evalBetween(dialect, "15", null),
            beforePos: await evalBetween(dialect, null, "15"),
            beforeZero: await evalBetween(dialect, null, "10"),
            beforeNeg: await evalBetween(dialect, null, "089"),
            freeIntGap: await evalBetween(dialect, "11", "15"),
            prefixGapWithZeros: await evalBetween(dialect, "15", "1501"),
            prefixGapPlain: await evalBetween(dialect, "15", "151"),
            prefixOnlyZerosReturnsNull: await evalBetween(
              dialect,
              "15",
              "1500"
            ),
            nonPrefixAdjacentInt: await evalBetween(dialect, "15", "16"),
            tiedReturnsNull: await evalBetween(dialect, "15", "15"),
            invertedReturnsNull: await evalBetween(dialect, "16", "15"),
            malformedLoReturnsNull: await evalBetween(dialect, "bad", "15"),
            malformedHiReturnsNull: await evalBetween(dialect, "15", "bad"),
            malformedNegZeroBodyReturnsNull: await evalBetween(
              dialect,
              "080",
              "15"
            ),
            malformedNegOverflowBodyReturnsNull: await evalBetween(
              dialect,
              "0791",
              "15"
            ),
            malformedLeadingZeroPosReturnsNull: await evalBetween(
              dialect,
              "205",
              "210"
            ),
            malformedTrailingZeroReturnsNull: await evalBetween(
              dialect,
              "150",
              "16"
            ),
            requiredLowerMissingReturnsNull: await evalBetween(
              dialect,
              null,
              "15",
              "lower"
            ),
            requiredUpperMissingReturnsNull: await evalBetween(
              dialect,
              "15",
              null,
              "upper"
            ),
            pastMaxKeyLengthReturnsNull: await evalBetween(
              dialect,
              longLo,
              longHi
            ),
            pastMaxIntReturnsNull: await evalBetween(
              dialect,
              "9999999999",
              null
            ),
            pastMinIntReturnsNull: await evalBetween(
              dialect,
              null,
              "00000000001"
            ),
          });
        }
        return;
      }

      if (kind === "between-mysql-spelling-and-equal-and-jitter") {
        const clients = await ensureLiveClients();
        const myExpr = between(
          spellings.mysql,
          sql`${"11"}`,
          sql`${"15"}`,
          sql`${"53"}`
        ).toStatement();
        const mySame = spellings.mysql
          .same(sql.raw("a"), sql.raw("b"))
          .toStatement();
        const sqSqlJitter = (await clients.sqlite3.$queryRaw(
          sql`SELECT ${between(spellings.sqlite, sql`${"11"}`, sql`${"15"}`, sql.raw("'53'"))} AS k`
        )) as { k: string | null }[];
        const stubQ = {
          column: (f: string, alias?: string) =>
            sql.raw(alias ? `${alias}."${f}"` : `"${f}"`),
          value: (_f: string, v: unknown) => sql`${v}`,
        };
        const eqFrags = equal(
          stubQ as never,
          { groupId: null, tenant: "t1" },
          "IS NULL",
          "t"
        ).map((f) => f.toStatement());
        const jitters = Array.from({ length: 30 }, () => jitter());
        const obs = {
          mysqlContainsBinaryLt: myExpr.includes("AS BINARY"),
          mysqlContainsRegexp: myExpr.includes("REGEXP"),
          mysqlContainsLpad: myExpr.includes("LPAD("),
          mysqlContainsTrimLeading: myExpr.includes("TRIM(LEADING '0'"),
          mysqlContainsConcat: myExpr.includes("CONCAT("),
          mysqlNoUndefined: !myExpr.includes("undefined"),
          mysqlSameNullSafe: mySame.includes("<=>"),
          sqliteSqlJitterWorks: sqSqlJitter[0]?.k ?? null,
          equalNullUsesNothing: eqFrags[0]!.includes('t."groupId" IS NULL'),
          equalValueUsesEq: eqFrags[1]!.includes('t."tenant" = '),
          jitterAllValidTwoDigitsNonZeroLast: jitters.every((j) =>
            JITTER_RE.test(j)
          ),
          jitterSpreadAtLeast8Of30: new Set(jitters).size >= 8,
          jitterSecondDigitSpreadAtLeast3Of30:
            new Set(jitters.map((j) => j[1])).size >= 3,
        };
        observe("sqlite3", obs);
        observe("pglite", obs);
        return;
      }

      // appendKey-all-dialects-grouping-bigint-and-sql-identity
      const render = (frag: unknown) =>
        typeof frag === "string" ? frag : (frag as Sql).toStatement();
      const makeCtx = (
        dialect: InsertValueContext["dialect"],
        rows: Record<string, unknown>[],
        read?: InsertValueContext["read"]
      ): InsertValueContext => ({
        model: "item",
        rows,
        field: "rank",
        sql: {
          dialect,
          column: (f: string) => sql.raw(`"${f}"`),
          table: () => sql.raw(`"item"`),
          value: (_: string, v: unknown) => sql`${v}`,
        } as never,
        dialect,
        ...(read && { read }),
      });
      const compute = (within: string[]) =>
        appendKey(within) as unknown as {
          compute(
            ctx: InsertValueContext,
            indexes: readonly number[]
          ): Promise<readonly unknown[]>;
        };

      const baseRows = [
        { groupId: "g1" },
        { groupId: "g2" },
        { groupId: "g1" },
        { groupId: null },
      ];
      const pgVals = (
        await compute(["groupId"]).compute(
          makeCtx("postgresql", baseRows),
          [0, 1, 2, 3]
        )
      ).map(render);
      const sqVals = (
        await compute(["groupId"]).compute(
          makeCtx("sqlite", baseRows),
          [0, 1, 2, 3]
        )
      ).map(render);
      const myNoReadVals = (
        await compute(["groupId"]).compute(
          makeCtx("mysql", baseRows),
          [0, 1, 2, 3]
        )
      ).map(render);

      const mysqlReads: string[] = [];
      const myReadVals = await compute(["groupId"]).compute(
        makeCtx(
          "mysql",
          [{ groupId: "g1" }, { groupId: "g2" }, { groupId: "g1" }],
          async (stmt) => {
            mysqlReads.push(render(stmt));
            return [{ g0: "15", g1: null }];
          }
        ),
        [0, 1, 2]
      );

      const surrealReads: string[] = [];
      const surrealVals = await compute(["groupId"]).compute(
        makeCtx(
          "surrealql",
          [{ groupId: "g1" }, { groupId: null }],
          async (stmt) => {
            const sText = render(stmt);
            surrealReads.push(sText);
            return sText.includes("= NONE") ? [] : [{ key: "13" }];
          }
        ),
        [0, 1]
      );

      // BigInt + distinct SQL object references group separately while same SQL ref groups together
      const sqlRefA = sql.raw("1");
      const sqlRefB = sql.raw("1");
      const specialRows = [
        { k: 10n },
        { k: 10n },
        { k: sqlRefA },
        { k: sqlRefA },
        { k: sqlRefB },
      ];
      const specialVals = (
        await compute(["k"]).compute(
          makeCtx("sqlite", specialRows),
          [0, 1, 2, 3, 4]
        )
      ).map(render);

      const myEmptyAnswerVals = await compute(["groupId"]).compute(
        makeCtx("mysql", [{ groupId: "g1" }], async () => []),
        [0]
      );

      const obs = {
        pgGroupedStepsOk:
          pgVals[0]!.includes("+ 1") &&
          pgVals[0]!.includes("~ '^[0-9]{2,}$'") &&
          pgVals[2]!.includes("+ 2") &&
          pgVals[3]!.includes("IS NULL"),
        sqliteGroupedStepsOk:
          sqVals[0]!.includes("+ 1") &&
          sqVals[0]!.includes("NOT GLOB '*[^0-9]*'") &&
          sqVals[2]!.includes("+ 2") &&
          sqVals[3]!.includes("IS NULL"),
        mysqlNoReadExpressionOk:
          myNoReadVals[0]!.includes("CHAR_LENGTH") &&
          myNoReadVals[0]!.includes("REGEXP '^[0-9]{2,}$'") &&
          myNoReadVals[2]!.includes("+ 2") &&
          myNoReadVals[3]!.includes("IS NULL"),
        mysqlReadPathCount: mysqlReads.length,
        mysqlReadSqlValid:
          mysqlReads[0]!.includes('MAX("rank")') &&
          mysqlReads[0]!.includes("AS g0") &&
          mysqlReads[0]!.includes("AS g1") &&
          mysqlReads[0]!.includes(", "),
        mysqlReadKeysValid: myReadVals.every(isKeyFormat),
        mysqlReadKey0Int: decodeKeyReference(
          myReadVals[0] as string
        )?.integer.toString(),
        mysqlReadKey1Int: decodeKeyReference(
          myReadVals[1] as string
        )?.integer.toString(),
        mysqlReadKey2Int: decodeKeyReference(
          myReadVals[2] as string
        )?.integer.toString(),
        mysqlEmptyAnswerInt: decodeKeyReference(
          myEmptyAnswerVals[0] as string
        )?.integer.toString(),
        surrealReadCount: surrealReads.length,
        surrealSqlValid: surrealReads.every(
          (sText) =>
            sText.includes('SELECT "rank" AS key') &&
            sText.includes('FROM "item"') &&
            sText.includes("string::matches(")
        ),
        surrealKeysValid: surrealVals.every(isKeyFormat),
        surrealKey0Int: decodeKeyReference(
          surrealVals[0] as string
        )?.integer.toString(),
        surrealKey1Int: decodeKeyReference(
          surrealVals[1] as string
        )?.integer.toString(),
        bigintAndSqlObjectGroupedSeparately:
          specialVals[0]!.includes("+ 1") &&
          specialVals[1]!.includes("+ 2") &&
          specialVals[2]!.includes("+ 1") &&
          specialVals[3]!.includes("+ 2") &&
          specialVals[4]!.includes("+ 1"),
      };
      observe("sqlite3", obs);
      observe("pglite", obs);
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_k, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `sql helper failed: ${String(err)}`,
        "ordering SQL helpers match specification"
      );
    }
    for (const dialect of ["sqlite3", "pglite"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} ordering SQL helpers match specification`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  reached: (kind, obs) => {
    if (
      obs.some((o) => o.checkpoint === "error") ||
      !obs.some((o) => o.checkpoint === "sqlite3") ||
      !obs.some((o) => o.checkpoint === "pglite")
    ) {
      return [];
    }
    switch (kind) {
      case "between-sql-live-pg-and-sqlite-all-branches":
        return ["liveSqlBetweenAllBranches"];
      case "between-mysql-spelling-and-equal-and-jitter":
        return ["mysqlSpellingAndJitter"];
      case "appendKey-all-dialects-grouping-bigint-and-sql-identity":
        return ["appendKeyAllDialects"];
      default: {
        const exhaustive: never = kind;
        return exhaustive;
      }
    }
  },
  calibrations: [
    {
      name: "rejects returning a non-null key for tied bounds on sqlite3",
      law: "sqlite3 ordering SQL helpers match specification",
      history: { enumerated: "between-sql-live-pg-and-sqlite-all-branches" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sqlite3"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  tiedReturnsNull: "1553",
                },
              }
            : o
        ),
    },
  ],
});
