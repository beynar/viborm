import {
  createClient,
  type VibORMClient,
  type VibORMConfig,
} from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import { QueryEngineError, VibORMErrorCode } from "@errors";
import "@migrations/dialects/postgres";
import "@migrations/dialects/sqlite";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import { PG } from "@schema/scalars/native-types";
import { sql } from "@sql";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import {
  formatObservedProductionError,
  hasErrorIdentity,
  isObservedProductionError,
  type ObservedProductionError,
  observeProductionError,
} from "@tests/fixtures/oracle-error-observation";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import fc from "fast-check";
import { afterAll, expect, test } from "vitest";

/**
 * Oracle Suite — Atomic Numeric Writes (`BigInt`, `Int`, `Number`, `Decimal`)
 * on PGlite and SQLite3 against a pure JS exact BigInt + rational reference model.
 *
 * Zero imports from `src/query-engine`.
 *
 * Laws:
 * 1. Every atomic operation (`increment`, `decrement`, `multiply`, `divide`, `set`)
 *    either stores the exact mathematical result (half-even for `Decimal`,
 *    truncating toward zero for `Int`/`BigInt`, exact IEEE-754 finite double for
 *    `Number`) OR refuses cleanly before mutating the table. Out-of-domain
 *    results and division by zero MUST refuse (never store REAL/Infinity/NULL).
 * 2. After EVERY refusal, the target row is strictly unchanged AND the entire
 *    table remains cleanly readable via `findUnique` and `findMany` (and on
 *    SQLite, integer/bigint/decimal columns never hold a `real` storage class).
 */

// =============================================================================
// Shared PGlite + SQLite3 environments (one instance each per file, < 2560 MiB)
// =============================================================================

interface SharedNumEnv {
  readonly pglite: ReturnType<typeof openTestPGlite>;
  readonly pgClient: NumClient;
  readonly sqClient: NumClient;
  readonly cleanup: () => Promise<void>;
}

let sharedEnv: Promise<SharedNumEnv> | undefined;

function ensureNumEnv(): Promise<SharedNumEnv> {
  if (sharedEnv === undefined) {
    sharedEnv = (async () => {
      const pglite = openTestPGlite();
      const pgDriver = new PGliteDriver({ client: pglite });
      const pgClient = createClient({ schema, driver: pgDriver });
      await push(pgClient);

      const sqDriver = new SQLite3Driver();
      const sqClient = createClient({ schema, driver: sqDriver });
      await push(sqClient);

      return {
        pglite,
        pgClient,
        sqClient,
        cleanup: async () => {
          await sqClient.$disconnect();
          await pgClient.$disconnect();
        },
      };
    })();
  }
  return sharedEnv;
}

afterAll(async () => {
  if (sharedEnv !== undefined) {
    const env = await sharedEnv;
    await env.cleanup();
    sharedEnv = undefined;
  }
});

async function resetAndSeedNumClient(client: NumClient): Promise<void> {
  const init = initialRows();
  // Use raw DELETE so a corrupted row from an earlier calibration/failure
  // cannot prevent cleanup.
  await client.$executeRaw(sql`DELETE FROM "numRow"`);
  await client.numRow.createMany({ data: [init.r1, init.r2] });
}

// =============================================================================
// Schema
// =============================================================================

const numRow = s.model({
  id: s.string().id(),
  i: s.int(),
  iOpt: s.int().nullable(),
  b: s.bigInt(),
  bOpt: s.bigInt().nullable(),
  n: s.number(),
  nOpt: s.number().nullable(),
  d: s.decimal({ precision: 10, scale: 2 }),
  dOpt: s.decimal({ precision: 10, scale: 2 }).nullable(),
  dEdge: s.decimal({ precision: 16, scale: 2 }),
});

const schema = { numRow };
type NumClient = VibORMClient<VibORMConfig<typeof schema>>;

// =============================================================================
// Pure JS Exact Reference Arithmetic (BigInt + Rationals, Half-Even)
// =============================================================================

const INT32_MIN = -2147483648n;
const INT32_MAX = 2147483647n;
const SAFE_INT_MIN = -9007199254740991n;
const SAFE_INT_MAX = 9007199254740991n;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;

type ArithOp = "increment" | "decrement" | "multiply" | "divide" | "set";
type DialectKind = "postgres" | "sqlite";

/** Parse a canonical decimal literal like `"-0.05"` into an integer coefficient at `scale`. */
function decimalToCoeff(literal: string, scale: number): bigint {
  const neg = literal.startsWith("-");
  const body = neg ? literal.slice(1) : literal;
  const dot = body.indexOf(".");
  let whole: string;
  let frac: string;
  if (dot === -1) {
    whole = body;
    frac = "";
  } else {
    whole = body.slice(0, dot);
    frac = body.slice(dot + 1);
  }
  if (frac.length > scale) {
    throw new Error(`Scale exceeded for ${literal} at scale ${scale}`);
  }
  const padded = `${whole}${frac.padEnd(scale, "0")}`;
  const mag = BigInt(padded);
  return neg ? -mag : mag;
}

const TRAILING_ZEROS_RE = /0+$/;

/** Canonical string for a scaled integer coefficient (`-0` -> `"0"`, strip trailing frac zeros). */
function coeffToCanonical(coeff: bigint, scale: number): string {
  if (coeff === 0n) return "0";
  const neg = coeff < 0n;
  const digits = (neg ? -coeff : coeff).toString().padStart(scale + 1, "0");
  if (scale === 0) return neg ? `-${digits}` : digits;
  const cut = digits.length - scale;
  const whole = digits.slice(0, cut);
  const frac = digits.slice(cut).replace(TRAILING_ZEROS_RE, "");
  const body = frac.length === 0 ? whole : `${whole}.${frac}`;
  return neg ? `-${body}` : body;
}

/** Exact rational division `num / den` rounded half-to-even (den > 0). */
function divHalfEven(num: bigint, den: bigint): bigint {
  if (den <= 0n) throw new Error("Denominator must be positive");
  const q = num / den; // truncates toward zero
  const r = num % den; // carries sign of num
  if (r === 0n) return q;
  const absR = r < 0n ? -r : r;
  const twiceR = absR * 2n;
  const step = num < 0n ? -1n : 1n;
  if (twiceR > den) return q + step;
  if (twiceR < den) return q;
  // Exact tie: round to even
  return q % 2n === 0n ? q : q + step;
}

function maxDecimalCoeff(precision: number): bigint {
  return 10n ** BigInt(precision) - 1n;
}

type ExactOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "must-refuse"; readonly reason: string }
  | {
      readonly kind: "may-refuse";
      readonly value: T;
      readonly reason: string;
    };

function evalIntOp(
  current: number | null,
  op: ArithOp,
  operand: number | null,
  dialect: DialectKind
): ExactOutcome<number | null> {
  if (op === "set") {
    if (operand === null) return { kind: "ok", value: null };
    const b = BigInt(operand);
    if (dialect === "postgres" && (b < INT32_MIN || b > INT32_MAX)) {
      return { kind: "must-refuse", reason: "pg int32 range" };
    }
    if (b < SAFE_INT_MIN || b > SAFE_INT_MAX) {
      return { kind: "must-refuse", reason: "safe int range" };
    }
    return { kind: "ok", value: operand };
  }
  if (operand === null) {
    return { kind: "must-refuse", reason: "null arithmetic operand" };
  }
  const by = BigInt(operand);
  if (dialect === "postgres" && (by < INT32_MIN || by > INT32_MAX)) {
    return { kind: "must-refuse", reason: "pg int32 operand range" };
  }
  // The operation schema rejects a zero divisor before reading the column.
  if (op === "divide" && by === 0n) {
    return { kind: "must-refuse", reason: "int division by zero" };
  }
  if (current === null) return { kind: "ok", value: null };
  const cur = BigInt(current);
  let res: bigint;
  switch (op) {
    case "increment":
      res = cur + by;
      break;
    case "decrement":
      res = cur - by;
      break;
    case "multiply":
      res = cur * by;
      break;
    case "divide":
      res = cur / by; // truncates toward zero
      break;
    default: {
      const _never: never = op;
      throw new Error(String(_never));
    }
  }
  if (dialect === "postgres" && (res < INT32_MIN || res > INT32_MAX)) {
    return { kind: "must-refuse", reason: "pg int32 overflow" };
  }
  if (res < SAFE_INT_MIN || res > SAFE_INT_MAX) {
    return { kind: "must-refuse", reason: "safe integer overflow" };
  }
  return { kind: "ok", value: Number(res) };
}

function evalBigIntOp(
  current: bigint | null,
  op: ArithOp,
  operand: bigint | null
): ExactOutcome<bigint | null> {
  if (op === "set") {
    if (operand === null) return { kind: "ok", value: null };
    if (operand < INT64_MIN || operand > INT64_MAX) {
      return { kind: "must-refuse", reason: "int64 range" };
    }
    return { kind: "ok", value: operand };
  }
  if (operand === null) {
    return { kind: "must-refuse", reason: "null arithmetic operand" };
  }
  if (operand < INT64_MIN || operand > INT64_MAX) {
    return { kind: "must-refuse", reason: "int64 operand range" };
  }
  if (op === "divide" && operand === 0n) {
    return { kind: "must-refuse", reason: "bigint division by zero" };
  }
  if (current === null) return { kind: "ok", value: null };
  let res: bigint;
  switch (op) {
    case "increment":
      res = current + operand;
      break;
    case "decrement":
      res = current - operand;
      break;
    case "multiply":
      res = current * operand;
      break;
    case "divide":
      res = current / operand;
      break;
    default: {
      const _never: never = op;
      throw new Error(String(_never));
    }
  }
  if (res < INT64_MIN || res > INT64_MAX) {
    return { kind: "must-refuse", reason: "bigint int64 overflow" };
  }
  return { kind: "ok", value: res };
}

function normalizeZero(x: number): number {
  return Object.is(x, -0) ? 0 : x;
}

function evalNumberOp(
  current: number | null,
  op: ArithOp,
  operand: number | null,
  dialect: DialectKind
): ExactOutcome<number | null> {
  if (op === "set") {
    if (operand === null) return { kind: "ok", value: null };
    if (!Number.isFinite(operand)) {
      return { kind: "must-refuse", reason: "non-finite float" };
    }
    return { kind: "ok", value: normalizeZero(operand) };
  }
  if (operand === null || !Number.isFinite(operand)) {
    return { kind: "must-refuse", reason: "invalid float operand" };
  }
  if (op === "divide" && operand === 0) {
    return { kind: "must-refuse", reason: "float division by zero" };
  }
  if (current === null) return { kind: "ok", value: null };
  let res: number;
  switch (op) {
    case "increment":
      res = current + operand;
      break;
    case "decrement":
      res = current - operand;
      break;
    case "multiply":
      res = current * operand;
      break;
    case "divide":
      res = current / operand;
      break;
    default: {
      const _never: never = op;
      throw new Error(String(_never));
    }
  }
  if (!Number.isFinite(res)) {
    return { kind: "must-refuse", reason: "float overflow to Infinity/NaN" };
  }
  const normalized = normalizeZero(res);
  // PostgreSQL rejects IEEE-754 underflow (non-zero operands producing 0) with 22003
  if (
    dialect === "postgres" &&
    normalized === 0 &&
    (op === "multiply" || op === "divide") &&
    current !== 0 &&
    operand !== 0
  ) {
    return {
      kind: "may-refuse",
      value: 0,
      reason: "pg float underflow",
    };
  }
  return { kind: "ok", value: normalized };
}

function isDecimalHalfEvenTie(
  current: string | null,
  op: ArithOp,
  operand: string | null,
  scale: number
): boolean {
  if (current === null || operand === null) return false;
  if (op !== "multiply" && op !== "divide") return false;
  const curC = decimalToCoeff(current, scale);
  const byC = decimalToCoeff(operand, scale);
  const scaleFactor = 10n ** BigInt(scale);
  if (op === "multiply") {
    const absNum = curC * byC < 0n ? -(curC * byC) : curC * byC;
    return 2n * (absNum % scaleFactor) === scaleFactor;
  }
  if (byC === 0n) return false;
  const absDen = byC < 0n ? -byC : byC;
  const prod = curC * scaleFactor;
  const absNum = prod < 0n ? -prod : prod;
  return 2n * (absNum % absDen) === absDen;
}

function evalDecimalOp(
  current: string | null,
  op: ArithOp,
  operand: string | null,
  precision: number,
  scale: number
): ExactOutcome<string | null> {
  const maxC = maxDecimalCoeff(precision);
  const scaleFactor = 10n ** BigInt(scale);

  if (op === "set") {
    if (operand === null) return { kind: "ok", value: null };
    const c = decimalToCoeff(operand, scale);
    if (c < -maxC || c > maxC) {
      return { kind: "must-refuse", reason: "decimal precision range" };
    }
    return { kind: "ok", value: coeffToCanonical(c, scale) };
  }
  if (operand === null) {
    return { kind: "must-refuse", reason: "null decimal operand" };
  }
  const byC = decimalToCoeff(operand, scale);
  if (byC < -maxC || byC > maxC) {
    return { kind: "must-refuse", reason: "decimal operand precision range" };
  }
  // Decimal division by zero is rejected pre-I/O even for nullable columns.
  if (op === "divide" && byC === 0n) {
    return { kind: "must-refuse", reason: "decimal division by zero" };
  }
  if (current === null) {
    return { kind: "ok", value: null };
  }
  const curC = decimalToCoeff(current, scale);
  let resC: bigint;
  switch (op) {
    case "increment":
      resC = curC + byC;
      break;
    case "decrement":
      resC = curC - byC;
      break;
    case "multiply":
      resC = divHalfEven(curC * byC, scaleFactor);
      break;
    case "divide": {
      const signedNum = byC < 0n ? -(curC * scaleFactor) : curC * scaleFactor;
      const absDen = byC < 0n ? -byC : byC;
      resC = divHalfEven(signedNum, absDen);
      break;
    }
    default: {
      const _never: never = op;
      throw new Error(String(_never));
    }
  }
  if (resC < -maxC || resC > maxC) {
    return { kind: "must-refuse", reason: "decimal precision overflow" };
  }
  return { kind: "ok", value: coeffToCanonical(resC, scale) };
}

// =============================================================================
// Model State & Commands
// =============================================================================

interface RowState {
  id: string;
  i: number;
  iOpt: number | null;
  b: bigint;
  bOpt: bigint | null;
  n: number;
  nOpt: number | null;
  d: string;
  dOpt: string | null;
  dEdge: string;
}

type NumCommand =
  | {
      readonly kind: "opInt";
      readonly rowId: "r1" | "r2";
      readonly nullable: boolean;
      readonly viaUpdateMany: boolean;
      readonly op: ArithOp;
      readonly operand: number | null;
    }
  | {
      readonly kind: "opBigInt";
      readonly rowId: "r1" | "r2";
      readonly nullable: boolean;
      readonly viaUpdateMany: boolean;
      readonly op: ArithOp;
      readonly operand: bigint | null;
    }
  | {
      readonly kind: "opNumber";
      readonly rowId: "r1" | "r2";
      readonly nullable: boolean;
      readonly viaUpdateMany: boolean;
      readonly op: ArithOp;
      readonly operand: number | null;
    }
  | {
      readonly kind: "opDecimal";
      readonly rowId: "r1" | "r2";
      readonly target: "d" | "dOpt" | "dEdge";
      readonly viaUpdateMany: boolean;
      readonly op: ArithOp;
      readonly operand: string | null;
    };

function initialRows(): Record<"r1" | "r2", RowState> {
  return {
    r1: {
      id: "r1",
      i: 10,
      iOpt: 10,
      b: 100n,
      bOpt: 100n,
      n: 12.5,
      nOpt: 12.5,
      d: "1.25",
      dOpt: "1.25",
      dEdge: "100",
    },
    r2: {
      id: "r2",
      i: -7,
      iOpt: null,
      b: -15n,
      bOpt: null,
      n: -3.5,
      nOpt: null,
      d: "-0.05",
      dOpt: null,
      dEdge: "99999999999999.99",
    },
  };
}

function cloneRows(
  rows: Record<"r1" | "r2", RowState>
): Record<"r1" | "r2", RowState> {
  return {
    r1: { ...rows.r1 },
    r2: { ...rows.r2 },
  };
}

function normalizeLiveRow(raw: {
  id: string;
  i: number;
  iOpt: number | null;
  b: bigint;
  bOpt: bigint | null;
  n: number;
  nOpt: number | null;
  d: unknown;
  dOpt: unknown;
  dEdge: unknown;
}): RowState {
  return {
    id: raw.id,
    i: raw.i,
    iOpt: raw.iOpt,
    b: raw.b,
    bOpt: raw.bOpt,
    n: normalizeZero(raw.n),
    nOpt: raw.nOpt === null ? null : normalizeZero(raw.nOpt),
    d: String(raw.d),
    dOpt: raw.dOpt === null ? null : String(raw.dOpt),
    dEdge: String(raw.dEdge),
  };
}

function rowsEqual(a: RowState, b: RowState): boolean {
  return (
    a.id === b.id &&
    a.i === b.i &&
    a.iOpt === b.iOpt &&
    a.b === b.b &&
    a.bOpt === b.bOpt &&
    a.n === b.n &&
    a.nOpt === b.nOpt &&
    a.d === b.d &&
    a.dOpt === b.dOpt &&
    a.dEdge === b.dEdge
  );
}

function formatRow(r: RowState): string {
  return JSON.stringify({
    ...r,
    b: `${r.b}n`,
    bOpt: r.bOpt === null ? null : `${r.bOpt}n`,
  });
}

// =============================================================================
// Generators (100% shrinkable without context)
// =============================================================================

const rowIdArb = fc.constantFrom<"r1" | "r2">("r1", "r2");
const opArb = fc.constantFrom<ArithOp>(
  "increment",
  "decrement",
  "multiply",
  "divide",
  "set"
);

const intOperandArb = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.constantFrom(-10, -3, -2, -1, 1, 2, 3, 5, 10, 42),
  },
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      0,
      2_147_483_647,
      -2_147_483_648,
      1_000_000,
      -1_000_000,
      9_007_199_254_740_991,
      -9_007_199_254_740_991,
      4_503_599_627_370_496
    ),
  }
);

const bigintOperandArb = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.constantFrom(-10n, -3n, -2n, -1n, 1n, 2n, 3n, 5n, 10n, 100n),
  },
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      0n,
      9223372036854775807n,
      -9223372036854775808n,
      4611686018427387904n,
      -4611686018427387904n,
      3037000500n
    ),
  }
);

const numberOperandArb = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.constantFrom(-10, -2.5, -1, 0.5, 1, 2, 2.5, 4, 10),
  },
  {
    weight: 3,
    arbitrary: fc.constantFrom(0, 1e308, -1e308, 1e10, -1e10, 1e-10, 1e-308),
  }
);

const decimalOperandArb = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.constantFrom(
      "-1.5",
      "-0.15",
      "-0.05",
      "0.05",
      "0.15",
      "0.2",
      "0.5",
      "1",
      "1.99",
      "2",
      "3",
      "8",
      "-8"
    ),
  },
  {
    weight: 2,
    arbitrary: fc.constantFrom(
      "0",
      "99999999.99",
      "-99999999.99",
      "1000000",
      "-1000000"
    ),
  }
);

const nullableDivZeroCommandArb: fc.Arbitrary<NumCommand> = fc.oneof(
  fc.record({
    kind: fc.constant("opInt" as const),
    rowId: rowIdArb,
    nullable: fc.constant(true),
    viaUpdateMany: fc.boolean(),
    op: fc.constant("divide" as const),
    operand: fc.constant(0),
  }),
  fc.record({
    kind: fc.constant("opBigInt" as const),
    rowId: rowIdArb,
    nullable: fc.constant(true),
    viaUpdateMany: fc.boolean(),
    op: fc.constant("divide" as const),
    operand: fc.constant(0n),
  }),
  fc.record({
    kind: fc.constant("opDecimal" as const),
    rowId: rowIdArb,
    target: fc.constant("dOpt" as const),
    viaUpdateMany: fc.boolean(),
    op: fc.constant("divide" as const),
    operand: fc.constant("0"),
  })
);

const commandArb: fc.Arbitrary<NumCommand> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("opInt" as const),
      rowId: rowIdArb,
      nullable: fc.boolean(),
      viaUpdateMany: fc.boolean(),
      op: opArb,
      operand: fc.oneof(
        { weight: 8, arbitrary: intOperandArb },
        { weight: 1, arbitrary: fc.constant(null) }
      ),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("opBigInt" as const),
      rowId: rowIdArb,
      nullable: fc.boolean(),
      viaUpdateMany: fc.boolean(),
      op: opArb,
      operand: fc.oneof(
        { weight: 8, arbitrary: bigintOperandArb },
        { weight: 1, arbitrary: fc.constant(null) }
      ),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("opNumber" as const),
      rowId: rowIdArb,
      nullable: fc.boolean(),
      viaUpdateMany: fc.boolean(),
      op: opArb,
      operand: fc.oneof(
        { weight: 8, arbitrary: numberOperandArb },
        { weight: 1, arbitrary: fc.constant(null) }
      ),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("opDecimal" as const),
      rowId: rowIdArb,
      target: fc.constantFrom<"d" | "dOpt" | "dEdge">("d", "dOpt", "dEdge"),
      viaUpdateMany: fc.boolean(),
      op: opArb,
      operand: fc.oneof(
        { weight: 8, arbitrary: decimalOperandArb },
        { weight: 1, arbitrary: fc.constant(null) }
      ),
    }),
  },
  { weight: 1, arbitrary: nullableDivZeroCommandArb }
);

const numberInfinityPairArb: fc.Arbitrary<readonly NumCommand[]> = fc
  .tuple(
    rowIdArb,
    fc.boolean(),
    fc.boolean(),
    fc.constantFrom(1, -1),
    fc.constantFrom<"increment" | "multiply" | "divide">(
      "increment",
      "multiply",
      "divide"
    )
  )
  .map(([rowId, nullable, viaUpdateMany, sign, overflowOp]) => [
    {
      kind: "opNumber" as const,
      rowId,
      nullable,
      viaUpdateMany: false,
      op: "set" as const,
      operand: sign * 1e308,
    },
    {
      kind: "opNumber" as const,
      rowId,
      nullable,
      viaUpdateMany,
      op: overflowOp,
      operand:
        overflowOp === "increment"
          ? sign * 1e308
          : overflowOp === "multiply"
            ? 1e10
            : 1e-10,
    },
  ]);

const decimalHalfEvenPairArb: fc.Arbitrary<readonly NumCommand[]> = fc
  .tuple(
    rowIdArb,
    fc.constantFrom<"d" | "dOpt" | "dEdge">("d", "dOpt", "dEdge"),
    fc.boolean(),
    fc.constantFrom("0.05", "0.15", "-0.05", "-0.15")
  )
  .map(([rowId, target, viaUpdateMany, start]) => [
    {
      kind: "opDecimal" as const,
      rowId,
      target,
      viaUpdateMany: false,
      op: "set" as const,
      operand: start,
    },
    {
      kind: "opDecimal" as const,
      rowId,
      target,
      viaUpdateMany,
      op: "multiply" as const,
      operand: "0.5",
    },
  ]);

const historyArb: fc.Arbitrary<readonly NumCommand[]> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.array(commandArb, { minLength: 1, maxLength: 20 }),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(
        fc.array(commandArb, { minLength: 0, maxLength: 10 }),
        fc.oneof(numberInfinityPairArb, decimalHalfEvenPairArb),
        fc.array(commandArb, { minLength: 0, maxLength: 8 })
      )
      .map(([pre, pair, post]) => [...pre, ...pair, ...post]),
  }
);

// =============================================================================
// Live Execution + Step-by-Step Law Verification
// =============================================================================

function buildUpdatePayload(cmd: NumCommand): Record<string, unknown> {
  const makeValue = (op: ArithOp, operand: unknown) =>
    op === "set" ? operand : { [op]: operand };
  switch (cmd.kind) {
    case "opInt":
      return {
        [cmd.nullable ? "iOpt" : "i"]: makeValue(cmd.op, cmd.operand),
      };
    case "opBigInt":
      return {
        [cmd.nullable ? "bOpt" : "b"]: makeValue(cmd.op, cmd.operand),
      };
    case "opNumber":
      return {
        [cmd.nullable ? "nOpt" : "n"]: makeValue(cmd.op, cmd.operand),
      };
    case "opDecimal":
      return {
        [cmd.target]: makeValue(cmd.op, cmd.operand),
      };
    default: {
      const _never: never = cmd;
      throw new Error(String(_never));
    }
  }
}

function evaluateModelStep(
  rows: Record<"r1" | "r2", RowState>,
  cmd: NumCommand,
  dialect: DialectKind
): ExactOutcome<RowState> {
  const cur = rows[cmd.rowId];
  switch (cmd.kind) {
    case "opInt": {
      if (!cmd.nullable && cmd.operand === null) {
        return { kind: "must-refuse", reason: "null into non-null int" };
      }
      const prev = cmd.nullable ? cur.iOpt : cur.i;
      const out = evalIntOp(prev, cmd.op, cmd.operand, dialect);
      if (out.kind === "must-refuse") return out;
      const next: RowState = cmd.nullable
        ? { ...cur, iOpt: out.value }
        : { ...cur, i: out.value as number };
      return out.kind === "ok"
        ? { kind: "ok", value: next }
        : { kind: "may-refuse", value: next, reason: out.reason };
    }
    case "opBigInt": {
      if (!cmd.nullable && cmd.operand === null) {
        return { kind: "must-refuse", reason: "null into non-null bigint" };
      }
      const prev = cmd.nullable ? cur.bOpt : cur.b;
      const out = evalBigIntOp(prev, cmd.op, cmd.operand);
      if (out.kind === "must-refuse") return out;
      const next: RowState = cmd.nullable
        ? { ...cur, bOpt: out.value }
        : { ...cur, b: out.value as bigint };
      return out.kind === "ok"
        ? { kind: "ok", value: next }
        : { kind: "may-refuse", value: next, reason: out.reason };
    }
    case "opNumber": {
      if (!cmd.nullable && cmd.operand === null) {
        return { kind: "must-refuse", reason: "null into non-null number" };
      }
      const prev = cmd.nullable ? cur.nOpt : cur.n;
      const out = evalNumberOp(prev, cmd.op, cmd.operand, dialect);
      if (out.kind === "must-refuse") return out;
      const next: RowState = cmd.nullable
        ? { ...cur, nOpt: out.value }
        : { ...cur, n: out.value as number };
      return out.kind === "ok"
        ? { kind: "ok", value: next }
        : { kind: "may-refuse", value: next, reason: out.reason };
    }
    case "opDecimal": {
      if (cmd.target !== "dOpt" && cmd.operand === null) {
        return { kind: "must-refuse", reason: "null into non-null decimal" };
      }
      const precision = cmd.target === "dEdge" ? 16 : 10;
      const prev =
        cmd.target === "d"
          ? cur.d
          : cmd.target === "dOpt"
            ? cur.dOpt
            : cur.dEdge;
      const out = evalDecimalOp(prev, cmd.op, cmd.operand, precision, 2);
      if (out.kind === "must-refuse") return out;
      const next: RowState =
        cmd.target === "d"
          ? { ...cur, d: out.value as string }
          : cmd.target === "dOpt"
            ? { ...cur, dOpt: out.value }
            : { ...cur, dEdge: out.value as string };
      return out.kind === "ok"
        ? { kind: "ok", value: next }
        : { kind: "may-refuse", value: next, reason: out.reason };
    }
    default: {
      const _never: never = cmd;
      throw new Error(String(_never));
    }
  }
}

interface SqliteStorageCheckRow {
  id: string;
  ti: string;
  tiOpt: string;
  tb: string;
  tbOpt: string;
  td: string;
  tdOpt: string;
  tdEdge: string;
}

async function assertSqliteExactStorageTypes(
  client: NumClient,
  stepIdx: number
): Promise<string | null> {
  const rows = await client.$queryRaw<SqliteStorageCheckRow>(
    sql`SELECT "id", typeof("i") AS "ti", typeof("iOpt") AS "tiOpt", typeof("b") AS "tb", typeof("bOpt") AS "tbOpt", typeof("d") AS "td", typeof("dOpt") AS "tdOpt", typeof("dEdge") AS "tdEdge" FROM "numRow"`
  );
  for (const r of rows) {
    for (const [col, typ] of [
      ["i", r.ti],
      ["iOpt", r.tiOpt],
      ["b", r.tb],
      ["bOpt", r.tbOpt],
      ["d", r.td],
      ["dOpt", r.tdOpt],
      ["dEdge", r.tdEdge],
    ] as const) {
      if (typ !== "integer" && typ !== "null") {
        return `step ${stepIdx}: SQLite column "${col}" on row "${r.id}" corrupted to storage class "${typ}"`;
      }
    }
  }
  return null;
}

interface HistoryCheckResult {
  readonly failure: string | null;
  readonly unexpectedError?: ObservedProductionError;
  readonly succeededKinds: readonly string[];
  readonly finalRows: Record<"r1" | "r2", RowState>;
}

interface FaultInjection {
  readonly injectSqliteRealOnBigIntOverflow?: boolean;
  readonly injectDecimalHalfUp?: boolean;
  readonly injectNullableDivZeroAsNull?: boolean;
}

type NumericHistory = readonly NumCommand[] | "sqlite-upsert" | "oid-upsert";

function updateCommands(history: NumericHistory) {
  if (typeof history === "string")
    throw new Error("Expected an update command history");
  return history;
}

async function runDialectHistory(
  client: NumClient,
  dialect: DialectKind,
  history: NumericHistory,
  fault: FaultInjection = {},
  reached?: (state: string) => void
): Promise<HistoryCheckResult> {
  const commands = updateCommands(history);
  await resetAndSeedNumClient(client);
  const model = cloneRows(initialRows());
  const succeededKinds: string[] = [];
  const pendingReach: string[] = [];

  for (let idx = 0; idx < commands.length; idx++) {
    const cmd = commands[idx]!;
    const previous = model[cmd.rowId];
    const expected = evaluateModelStep(model, cmd, dialect);
    const data = buildUpdatePayload(cmd);

    let threw = false;
    let returnedRow: RowState | undefined;

    try {
      // Optional calibration fault injections (only used in calibration tests)
      if (
        fault.injectSqliteRealOnBigIntOverflow &&
        dialect === "sqlite" &&
        cmd.kind === "opBigInt" &&
        expected.kind === "must-refuse"
      ) {
        await client.$executeRaw(
          sql`UPDATE "numRow" SET "b" = 9.223372036854776e18 WHERE "id" = ${cmd.rowId}`
        );
        threw = true; // Simulate decode throwing AFTER the REAL write landed
      } else if (
        fault.injectDecimalHalfUp &&
        cmd.kind === "opDecimal" &&
        cmd.target === "d" &&
        cmd.op === "multiply" &&
        model[cmd.rowId].d === "0.05" &&
        cmd.operand === "0.5"
      ) {
        const updated = await client.numRow.update({
          where: { id: cmd.rowId },
          data: { d: "0.03" },
        });
        returnedRow = normalizeLiveRow(updated);
      } else if (
        fault.injectNullableDivZeroAsNull &&
        cmd.kind === "opInt" &&
        cmd.nullable &&
        cmd.op === "divide" &&
        cmd.operand === 0
      ) {
        const updated = await client.numRow.update({
          where: { id: cmd.rowId },
          data: { iOpt: null },
        });
        returnedRow = normalizeLiveRow(updated);
      } else if (cmd.viaUpdateMany) {
        const { count } = await client.numRow.updateMany({
          where: { id: cmd.rowId },
          data: data as never,
        });
        if (count !== 1)
          return {
            failure: `${dialect} step ${idx}: updateMany matched ${count} rows for one id`,
            succeededKinds,
            finalRows: model,
          };
      } else {
        const updated = await client.numRow.update({
          where: { id: cmd.rowId },
          data: data as never,
        });
        returnedRow = normalizeLiveRow(updated);
      }
    } catch (error) {
      const zeroDivisor =
        cmd.op === "divide" && (cmd.operand === 0 || cmd.operand === 0n);
      const isExpectedRefusal =
        (!zeroDivisor ||
          hasErrorIdentity(error, {
            name: "ValidationError",
            code: VibORMErrorCode.VALIDATION_FAILED,
          }) ||
          (cmd.kind === "opDecimal" &&
            hasErrorIdentity(error, {
              name: "QueryEngineError",
              code: VibORMErrorCode.INTERNAL_ERROR,
            }))) &&
        (hasErrorIdentity(error, {
          name: "ValidationError",
          code: VibORMErrorCode.VALIDATION_FAILED,
        }) ||
          hasErrorIdentity(error, {
            name: "QueryError",
            code: VibORMErrorCode.QUERY_OUT_OF_RANGE,
          }) ||
          (dialect === "sqlite" &&
            cmd.kind === "opDecimal" &&
            hasErrorIdentity(error, { name: "CheckConstraintError" })) ||
          (cmd.kind === "opDecimal" &&
            cmd.op === "divide" &&
            hasErrorIdentity(error, {
              name: "QueryEngineError",
              code: VibORMErrorCode.INTERNAL_ERROR,
            }) &&
            error instanceof QueryEngineError &&
            error.message ===
              `Cannot divide decimal '${cmd.target}' by zero.`));
      if (!isExpectedRefusal) {
        const observed = observeProductionError(error);
        return {
          failure: `${dialect} step ${idx} (${cmd.kind}/${cmd.op}): ${formatObservedProductionError(observed)}`,
          unexpectedError: observed,
          succeededKinds,
          finalRows: model,
        };
      }
      threw = true;
    }

    if (threw) {
      if (expected.kind === "ok") {
        return {
          failure: `${dialect} step ${idx} (${cmd.kind}/${cmd.op}): unexpectedly refused valid operation (row=${formatRow(model[cmd.rowId])}, operand=${String(cmd.operand)})`,
          succeededKinds,
          finalRows: model,
        };
      }
      // Law 2: after ANY refusal, the table MUST stay readable and untouched!
      if (dialect === "sqlite") {
        const typeErr = await assertSqliteExactStorageTypes(client, idx);
        if (typeErr !== null) {
          return { failure: typeErr, succeededKinds, finalRows: model };
        }
      }
      let readSingle: RowState | null = null;
      let readAll: RowState[] = [];
      try {
        const one = await client.numRow.findUnique({
          where: { id: cmd.rowId },
        });
        readSingle = one ? normalizeLiveRow(one) : null;
        const all = await client.numRow.findMany({
          orderBy: { id: "asc" },
        });
        readAll = all.map(normalizeLiveRow);
      } catch (readErr) {
        return {
          failure: `${dialect} step ${idx} (${cmd.kind}/${cmd.op}): table became UNREADABLE after refusal: ${readErr instanceof Error ? readErr.message : String(readErr)}`,
          succeededKinds,
          finalRows: model,
        };
      }
      if (readSingle === null || !rowsEqual(readSingle, model[cmd.rowId])) {
        return {
          failure: `${dialect} step ${idx} (${cmd.kind}/${cmd.op}): row mutated after refusal: expected ${formatRow(model[cmd.rowId])}, got ${readSingle ? formatRow(readSingle) : "null"}`,
          succeededKinds,
          finalRows: model,
        };
      }
      if (
        readAll.length !== 2 ||
        !rowsEqual(readAll[0]!, model.r1) ||
        !rowsEqual(readAll[1]!, model.r2)
      ) {
        return {
          failure: `${dialect} step ${idx} (${cmd.kind}/${cmd.op}): table snapshot changed after refusal`,
          succeededKinds,
          finalRows: model,
        };
      }
    } else {
      if (expected.kind === "must-refuse") {
        return {
          failure: `${dialect} step ${idx} (${cmd.kind}/${cmd.op}): MUST have refused (${expected.reason}) but succeeded!`,
          succeededKinds,
          finalRows: model,
        };
      }
      succeededKinds.push(cmd.kind);
      model[cmd.rowId] = expected.value;

      if (dialect === "sqlite") {
        const typeErr = await assertSqliteExactStorageTypes(client, idx);
        if (typeErr !== null) {
          return { failure: typeErr, succeededKinds, finalRows: model };
        }
      }

      const one = await client.numRow.findUnique({
        where: { id: cmd.rowId },
      });
      if (!one) {
        return {
          failure: `${dialect} step ${idx}: row disappeared after update`,
          succeededKinds,
          finalRows: model,
        };
      }
      const liveRow = normalizeLiveRow(one);
      if (!rowsEqual(liveRow, model[cmd.rowId])) {
        return {
          failure: `${dialect} step ${idx} (${cmd.kind}/${cmd.op}): stored row mismatch: expected ${formatRow(model[cmd.rowId])}, got ${formatRow(liveRow)}`,
          succeededKinds,
          finalRows: model,
        };
      }
      if (returnedRow !== undefined && !rowsEqual(returnedRow, liveRow)) {
        return {
          failure: `${dialect} step ${idx} (${cmd.kind}/${cmd.op}): returned row differs from re-read: returned=${formatRow(returnedRow)}, reread=${formatRow(liveRow)}`,
          succeededKinds,
          finalRows: model,
        };
      }
    }

    // Only the live, checked SQLite step contributes reach. A permitted refusal
    // must not advance a second speculative model of the remaining commands.
    if (!reached) continue;
    if (!threw && cmd.viaUpdateMany)
      pendingReach.push("atomicMutationViaUpdateMany");
    if (threw && expected.kind === "must-refuse") {
      const nullable =
        cmd.kind === "opDecimal" ? cmd.target === "dOpt" : cmd.nullable;
      if (nullable && expected.reason.includes("division by zero"))
        pendingReach.push("nullableDivideByZeroRefused");
      if (expected.reason === "bigint int64 overflow")
        pendingReach.push("bigIntOverflowRefused");
      if (expected.reason === "safe integer overflow")
        pendingReach.push("intSafeBoundOverflowRefused");
      if (expected.reason === "float overflow to Infinity/NaN")
        pendingReach.push("numberInfinityOverflowRefused");
      if (expected.reason === "decimal precision overflow")
        pendingReach.push("decimalPrecisionOverflowRefused");
    } else if (
      !threw &&
      cmd.kind === "opDecimal" &&
      isDecimalHalfEvenTie(previous[cmd.target], cmd.op, cmd.operand, 2)
    ) {
      pendingReach.push("decimalHalfEvenTieRounded");
    }
  }

  // Final full-table read check
  const all = (await client.numRow.findMany({ orderBy: { id: "asc" } })).map(
    normalizeLiveRow
  );
  if (
    all.length !== 2 ||
    !rowsEqual(all[0]!, model.r1) ||
    !rowsEqual(all[1]!, model.r2)
  ) {
    return {
      failure: `${dialect} final findMany mismatch`,
      succeededKinds,
      finalRows: model,
    };
  }
  if (reached) {
    for (const state of pendingReach) reached(state);
  }
  return { failure: null, succeededKinds, finalRows: model };
}

// =============================================================================
// Fixed Regression Histories
// =============================================================================

const BUG_B_OVERFLOW_HISTORY: readonly NumCommand[] = [
  {
    kind: "opInt",
    rowId: "r2",
    nullable: true,
    viaUpdateMany: true,
    op: "divide",
    operand: 0,
  },
  {
    kind: "opBigInt",
    rowId: "r2",
    nullable: true,
    viaUpdateMany: false,
    op: "divide",
    operand: 0n,
  },
  {
    kind: "opNumber",
    rowId: "r2",
    nullable: true,
    viaUpdateMany: true,
    op: "divide",
    operand: 0,
  },
  // BigInt int64 overflow: increment, decrement, multiply, divide(-2^63 / -1), div0
  {
    kind: "opBigInt",
    rowId: "r1",
    nullable: false,
    viaUpdateMany: false,
    op: "set",
    operand: 9223372036854775807n,
  },
  {
    kind: "opBigInt",
    rowId: "r1",
    nullable: false,
    viaUpdateMany: false,
    op: "increment",
    operand: 1n,
  },
  {
    kind: "opBigInt",
    rowId: "r1",
    nullable: false,
    viaUpdateMany: true,
    op: "multiply",
    operand: 2n,
  },
  {
    kind: "opBigInt",
    rowId: "r1",
    nullable: false,
    viaUpdateMany: false,
    op: "set",
    operand: -9223372036854775808n,
  },
  {
    kind: "opBigInt",
    rowId: "r1",
    nullable: false,
    viaUpdateMany: false,
    op: "decrement",
    operand: 1n,
  },
  {
    kind: "opBigInt",
    rowId: "r1",
    nullable: false,
    viaUpdateMany: false,
    op: "divide",
    operand: -1n,
  },
  {
    kind: "opBigInt",
    rowId: "r1",
    nullable: true,
    viaUpdateMany: false,
    op: "divide",
    operand: 0n,
  },
  // Int safe-integer overflow on SQLite (and int32 on PG) + div0 on nullable
  {
    kind: "opInt",
    rowId: "r1",
    nullable: false,
    viaUpdateMany: false,
    op: "set",
    operand: 9_007_199_254_740_991,
  },
  {
    kind: "opInt",
    rowId: "r1",
    nullable: false,
    viaUpdateMany: false,
    op: "increment",
    operand: 1,
  },
  {
    kind: "opInt",
    rowId: "r1",
    nullable: false,
    viaUpdateMany: true,
    op: "multiply",
    operand: 2,
  },
  {
    kind: "opInt",
    rowId: "r1",
    nullable: true,
    viaUpdateMany: false,
    op: "divide",
    operand: 0,
  },
  // Number float overflow to Infinity + div0 on nullable
  {
    kind: "opNumber",
    rowId: "r1",
    nullable: false,
    viaUpdateMany: false,
    op: "set",
    operand: 1e308,
  },
  {
    kind: "opNumber",
    rowId: "r1",
    nullable: false,
    viaUpdateMany: false,
    op: "multiply",
    operand: 1e10,
  },
  {
    kind: "opNumber",
    rowId: "r1",
    nullable: false,
    viaUpdateMany: true,
    op: "increment",
    operand: 1e308,
  },
  {
    kind: "opNumber",
    rowId: "r1",
    nullable: false,
    viaUpdateMany: false,
    op: "divide",
    operand: 1e-10,
  },
  {
    kind: "opNumber",
    rowId: "r1",
    nullable: true,
    viaUpdateMany: false,
    op: "divide",
    operand: 0,
  },
];

const DECIMAL_HALF_EVEN_HISTORY: readonly NumCommand[] = [
  // Positive ties: 0.05 * 0.5 -> 0.02 (even), 0.15 * 0.5 -> 0.08 (even)
  {
    kind: "opDecimal",
    rowId: "r1",
    target: "d",
    viaUpdateMany: false,
    op: "set",
    operand: "0.05",
  },
  {
    kind: "opDecimal",
    rowId: "r1",
    target: "d",
    viaUpdateMany: false,
    op: "multiply",
    operand: "0.5",
  },
  {
    kind: "opDecimal",
    rowId: "r1",
    target: "d",
    viaUpdateMany: false,
    op: "set",
    operand: "0.15",
  },
  {
    kind: "opDecimal",
    rowId: "r1",
    target: "d",
    viaUpdateMany: false,
    op: "multiply",
    operand: "0.5",
  },
  // Negative ties: -0.05 * 0.5 -> -0.02, -0.15 * 0.5 -> -0.08
  {
    kind: "opDecimal",
    rowId: "r2",
    target: "d",
    viaUpdateMany: false,
    op: "multiply",
    operand: "0.5",
  },
  {
    kind: "opDecimal",
    rowId: "r2",
    target: "d",
    viaUpdateMany: false,
    op: "set",
    operand: "-0.15",
  },
  {
    kind: "opDecimal",
    rowId: "r2",
    target: "d",
    viaUpdateMany: false,
    op: "multiply",
    operand: "0.5",
  },
  // Division ties: 1/8 -> 0.12, 3/8 -> 0.38, -1/8 -> -0.12
  {
    kind: "opDecimal",
    rowId: "r1",
    target: "d",
    viaUpdateMany: false,
    op: "set",
    operand: "1",
  },
  {
    kind: "opDecimal",
    rowId: "r1",
    target: "d",
    viaUpdateMany: false,
    op: "divide",
    operand: "8",
  },
  {
    kind: "opDecimal",
    rowId: "r1",
    target: "d",
    viaUpdateMany: false,
    op: "set",
    operand: "3",
  },
  {
    kind: "opDecimal",
    rowId: "r1",
    target: "d",
    viaUpdateMany: false,
    op: "divide",
    operand: "8",
  },
  // p+s=18 boundary edge + overflow refusal + divide by zero
  {
    kind: "opDecimal",
    rowId: "r2",
    target: "dEdge",
    viaUpdateMany: false,
    op: "multiply",
    operand: "1",
  },
  {
    kind: "opDecimal",
    rowId: "r2",
    target: "dEdge",
    viaUpdateMany: false,
    op: "multiply",
    operand: "2",
  },
  {
    kind: "opDecimal",
    rowId: "r2",
    target: "dOpt",
    viaUpdateMany: false,
    op: "divide",
    operand: "0",
  },
];

// =============================================================================
// Oracle Property
// =============================================================================

interface DualRunSummary {
  readonly pgUnexpectedError: ObservedProductionError | null;
  readonly sqliteUnexpectedError: ObservedProductionError | null;
  readonly pgFailure: string | null;
  readonly sqliteFailure: string | null;
  readonly pgFinal: string;
  readonly sqliteFinal: string;
}

function summarizeRun(
  pg: HistoryCheckResult,
  sqlite: HistoryCheckResult
): DualRunSummary {
  return {
    pgUnexpectedError: pg.unexpectedError ?? null,
    sqliteUnexpectedError: sqlite.unexpectedError ?? null,
    pgFailure: pg.failure,
    sqliteFailure: sqlite.failure,
    pgFinal: `${formatRow(pg.finalRows.r1)}|${formatRow(pg.finalRows.r2)}`,
    sqliteFinal: `${formatRow(sqlite.finalRows.r1)}|${formatRow(sqlite.finalRows.r2)}`,
  };
}

oracleProperty<NumericHistory, null>({
  id: "viborm.write.numeric-arithmetic-exactness",
  law: {
    statement:
      "Atomic numeric writes (`increment`, `decrement`, `multiply`, `divide`, `set`) on `BigInt`, `Int`, `Number`, and `Decimal` either store the exact mathematical value (half-even for Decimal, truncating toward zero for Int/BigInt, finite IEEE-754 double for Number) or refuse atomically before mutating, leaving the row untouched and the entire table readable on both PGlite and SQLite3. Existing-row upserts must reject out-of-range updates with QueryError V2005 even when only the ID is selected.",
    authority:
      "src/adapters/AGENTS.md — physical domains. docs/content/docs/client/(update)/update-many.mdx — count of matching rows. docs/content/docs/client/(update)/upsert.mdx — existing rows take the update branch.",
    limits:
      "PostgreSQL Int is int32 and refuses subnormal float underflow; SQLite Int is JS safe integer; BigInt is signed int64 on both. Fixed upserts exercise SQLite ID-only selection and PGlite OID underflow with full selection.",
  },
  owns: [
    "src/query-engine/raptor3/write/verbs.ts#Verbs.updateMany",
    "src/query-engine/raptor3/write/verbs.ts#Verbs.upsert",
    "src/adapters/databases/sqlite/sqlite-adapter.ts#sqliteIntegerPrecision",
    "src/adapters/databases/sqlite/sqlite-adapter.ts#overflowCoefficient",
    "src/adapters/databases/sqlite/sqlite-adapter.ts#guardedCoefficientAssignment",
    "src/adapters/databases/sqlite/sqlite-adapter.ts#sqliteNumericAssign",
    "src/adapters/databases/sqlite/sqlite-adapter.ts#increment",
    "src/adapters/databases/sqlite/sqlite-adapter.ts#decrement",
    "src/adapters/databases/sqlite/sqlite-adapter.ts#multiply",
    "src/adapters/databases/sqlite/sqlite-adapter.ts#divide",
    "src/adapters/databases/postgres/postgres-adapter.ts",
    "src/adapters/shared/decimal-arithmetic.ts",
    "src/query-engine/raptor3/shared/decimal.ts",
  ],
  histories: {
    fixed: [
      { name: "sqlite-id-only-upsert-overflow", history: "sqlite-upsert" },
      { name: "postgres-oid-upsert-underflow", history: "oid-upsert" },
      {
        name: "bug-b-sqlite-bigint-int-number-overflow-and-div0",
        history: BUG_B_OVERFLOW_HISTORY,
      },
      {
        name: "decimal-half-even-ties-and-bounds",
        history: DECIMAL_HALF_EVEN_HISTORY,
      },
    ],
    arbitrary: fc.oneof(
      { weight: 35, arbitrary: historyArb },
      { weight: 1, arbitrary: fc.constantFrom("sqlite-upsert", "oid-upsert") }
    ),
    fixedSeeds: [20_260_903],
    runs: 35,
    bases: 2,
    states: [
      "bigIntOverflowRefused",
      "intSafeBoundOverflowRefused",
      "numberInfinityOverflowRefused",
      "nullableDivideByZeroRefused",
      "decimalHalfEvenTieRounded",
      "decimalPrecisionOverflowRefused",
    ],
    measured: ["atomicMutationViaUpdateMany"],
    constructed: [
      {
        name: "bigint-and-int-overflow-with-div0-on-base",
        enters: [
          "bigIntOverflowRefused",
          "intSafeBoundOverflowRefused",
          "nullableDivideByZeroRefused",
        ],
        build: (base) => [
          {
            kind: "opInt",
            rowId: "r1",
            nullable: false,
            viaUpdateMany: true,
            op: "set",
            operand: 42,
          },
          {
            kind: "opInt",
            rowId: "r1",
            nullable: false,
            viaUpdateMany: false,
            op: "increment",
            operand: 5,
          },
          {
            kind: "opBigInt",
            rowId: "r1",
            nullable: false,
            viaUpdateMany: false,
            op: "set",
            operand: 9223372036854775807n,
          },
          {
            kind: "opBigInt",
            rowId: "r1",
            nullable: false,
            viaUpdateMany: false,
            op: "increment",
            operand: 1n,
          },
          {
            kind: "opInt",
            rowId: "r1",
            nullable: false,
            viaUpdateMany: false,
            op: "set",
            operand: 9_007_199_254_740_991,
          },
          {
            kind: "opInt",
            rowId: "r1",
            nullable: false,
            viaUpdateMany: false,
            op: "increment",
            operand: 1,
          },
          {
            kind: "opInt",
            rowId: "r1",
            nullable: true,
            viaUpdateMany: false,
            op: "divide",
            operand: 0,
          },
          ...(typeof base === "string" ? [] : base.slice(0, 13)),
        ],
      },
      {
        name: "number-infinity-and-decimal-half-even-on-base",
        enters: [
          "numberInfinityOverflowRefused",
          "decimalHalfEvenTieRounded",
          "decimalPrecisionOverflowRefused",
        ],
        build: (base) => [
          {
            kind: "opNumber",
            rowId: "r1",
            nullable: false,
            viaUpdateMany: false,
            op: "set",
            operand: 1e308,
          },
          {
            kind: "opNumber",
            rowId: "r1",
            nullable: false,
            viaUpdateMany: true,
            op: "increment",
            operand: 1e308,
          },
          {
            kind: "opDecimal",
            rowId: "r1",
            target: "d",
            viaUpdateMany: false,
            op: "set",
            operand: "0.05",
          },
          {
            kind: "opDecimal",
            rowId: "r1",
            target: "d",
            viaUpdateMany: false,
            op: "multiply",
            operand: "0.5",
          },
          {
            kind: "opDecimal",
            rowId: "r2",
            target: "dEdge",
            viaUpdateMany: false,
            op: "multiply",
            operand: "2",
          },
          ...(typeof base === "string" ? [] : base.slice(0, 15)),
        ],
      },
    ],
  },
  model: () => null,
  driver: async (commands, observe) => {
    if (typeof commands === "string") {
      const outcomes =
        commands === "sqlite-upsert"
          ? await sqliteUpsertBoundaries()
          : await oidUpsertBoundary();
      for (const result of outcomes) observe("attempt", result);
      return;
    }
    const { pgClient, sqClient } = await ensureNumEnv();
    const pg = await runDialectHistory(pgClient, "postgres", commands);
    const sqlite = await runDialectHistory(
      sqClient,
      "sqlite",
      commands,
      {},
      (state) => observe("reach", state)
    );
    observe("result", summarizeRun(pg, sqlite));
  },
  check: (history, observations) => {
    if (typeof history === "string") {
      const unexpected = observations.find((o) =>
        isObservedProductionError(o.value)
      );
      if (unexpected && isObservedProductionError(unexpected.value)) {
        return violation(
          history,
          formatObservedProductionError(unexpected.value),
          "exact result or atomic refusal with readable table"
        );
      }
      const count = history === "sqlite-upsert" ? 4 : 1;
      if (
        observations.length !== count ||
        observations.some((o) => o.value !== "refused")
      ) {
        return violation(
          history,
          `Expected ${count} atomic V2005 refusals, observed ${JSON.stringify(observations)}`,
          "exact result or atomic refusal with readable table"
        );
      }
      return pass;
    }
    const out = observations.find((o) => o.checkpoint === "result")?.value as
      | DualRunSummary
      | undefined;
    if (!out) {
      return violation(
        "result",
        "missing dual-run observation",
        "exact numeric writes"
      );
    }
    if (out.pgUnexpectedError !== null) {
      return violation(
        "postgres",
        `postgres ${formatObservedProductionError(out.pgUnexpectedError)}`,
        "exact result or atomic refusal with readable table"
      );
    }
    if (out.sqliteUnexpectedError !== null) {
      return violation(
        "sqlite",
        `sqlite ${formatObservedProductionError(out.sqliteUnexpectedError)}`,
        "exact result or atomic refusal with readable table"
      );
    }
    if (out.pgFailure !== null) {
      return violation(
        "postgres",
        `postgres numeric arithmetic law violated: ${out.pgFailure}`,
        "exact result or atomic refusal with readable table"
      );
    }
    if (out.sqliteFailure !== null) {
      return violation(
        "sqlite",
        `sqlite numeric arithmetic law violated: ${out.sqliteFailure}`,
        "exact result or atomic refusal with readable table"
      );
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects unexpected production error instead of treating it as a valid refusal",
      history: { fixed: "bug-b-sqlite-bigint-int-number-overflow-and-div0" },
      law: "exact result or atomic refusal with readable table",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" &&
          typeof o.value === "object" &&
          o.value !== null
            ? {
                ...o,
                value: {
                  ...o.value,
                  sqliteUnexpectedError: {
                    kind: "unexpected-error",
                    name: "QueryError",
                    code: VibORMErrorCode.QUERY_FAILED,
                    statementIndex: null,
                  },
                },
              }
            : o
        ),
    },
    {
      name: "rejects skipping the update on an existing row despite unchanged storage",
      history: { fixed: "sqlite-id-only-upsert-overflow" },
      law: "exact result or atomic refusal with readable table",
      corrupt: (trace) =>
        trace.map((o, index) =>
          index === 0 ? { ...o, value: "accepted" } : o
        ),
    },
    {
      name: "rejects REAL stored in SQLite on BigInt overflow",
      law: "exact result or atomic refusal with readable table",
      history: { fixed: "bug-b-sqlite-bigint-int-number-overflow-and-div0" },
      driver: async (commands, observe) => {
        const { pgClient, sqClient } = await ensureNumEnv();
        const pg = await runDialectHistory(pgClient, "postgres", commands);
        const sqlite = await runDialectHistory(sqClient, "sqlite", commands, {
          injectSqliteRealOnBigIntOverflow: true,
        });
        observe("result", summarizeRun(pg, sqlite));
      },
    },
    {
      name: "rejects half-up rounding instead of half-even for Decimal",
      law: "exact result or atomic refusal with readable table",
      history: { fixed: "decimal-half-even-ties-and-bounds" },
      driver: async (commands, observe) => {
        const { pgClient, sqClient } = await ensureNumEnv();
        const pg = await runDialectHistory(pgClient, "postgres", commands, {
          injectDecimalHalfUp: true,
        });
        const sqlite = await runDialectHistory(sqClient, "sqlite", commands);
        observe("result", summarizeRun(pg, sqlite));
      },
    },
    {
      name: "rejects silent NULL written on nullable integer divide-by-zero",
      law: "exact result or atomic refusal with readable table",
      history: { fixed: "bug-b-sqlite-bigint-int-number-overflow-and-div0" },
      driver: async (commands, observe) => {
        const { pgClient, sqClient } = await ensureNumEnv();
        const pg = await runDialectHistory(pgClient, "postgres", commands);
        const sqlite = await runDialectHistory(sqClient, "sqlite", commands, {
          injectNullableDivZeroAsNull: true,
        });
        observe("result", summarizeRun(pg, sqlite));
      },
    },
  ],
});

// =============================================================================
// Coverage Health Check: >= 20% success rate for every command kind
// =============================================================================

test("viborm.write.numeric-arithmetic-exactness: every command kind succeeds in >= 20% of generated attempts", () => {
  const samples = fc.sample(historyArb, { seed: 20_260_903, numRuns: 100 });
  const attempted = new Map<string, number>();
  const succeeded = new Map<string, number>();

  for (const history of samples) {
    const model = cloneRows(initialRows());
    for (const cmd of history) {
      attempted.set(cmd.kind, (attempted.get(cmd.kind) ?? 0) + 1);
      const out = evaluateModelStep(model, cmd, "sqlite");
      if (out.kind === "ok") {
        model[cmd.rowId] = out.value;
        succeeded.set(cmd.kind, (succeeded.get(cmd.kind) ?? 0) + 1);
      }
    }
  }

  for (const kind of ["opInt", "opBigInt", "opNumber", "opDecimal"]) {
    const total = attempted.get(kind) ?? 0;
    const ok = succeeded.get(kind) ?? 0;
    expect(total, `kind=${kind} never generated`).toBeGreaterThan(0);
    expect(
      ok / total,
      `kind=${kind} success rate ${ok}/${total} < 20%`
    ).toBeGreaterThanOrEqual(0.2);
  }
});

// Observe the targeted write alone. Setup and readback errors must escape;
// a successful no-op and a wrong exception both violate the refusal law.
async function rangeOutcome(
  write: () => PromiseLike<unknown>
): Promise<string | ObservedProductionError> {
  try {
    await write();
    return "accepted";
  } catch (error) {
    if (
      hasErrorIdentity(error, {
        name: "QueryError",
        code: VibORMErrorCode.QUERY_OUT_OF_RANGE,
      })
    )
      return "refused";
    return observeProductionError(error);
  }
}

async function sqliteUpsertBoundaries() {
  const { sqClient } = await ensureNumEnv();
  await resetAndSeedNumClient(sqClient);
  const boundary = {
    i: Number.MAX_SAFE_INTEGER,
    b: INT64_MAX,
    bOpt: INT64_MIN,
    n: 1e308,
  };
  const where = { id: "r1" };
  await sqClient.numRow.update({ where, data: boundary });
  const seed = initialRows();
  const expected = { ...seed.r1, ...boundary };
  const outcomes: (string | ObservedProductionError)[] = [];
  for (const update of [
    { b: { increment: 1n } },
    { i: { increment: 1 } },
    { n: { increment: 1e308 } },
    { bOpt: { divide: -1n } },
  ]) {
    const result = await rangeOutcome(() =>
      sqClient.numRow.upsert({
        where,
        create: {
          ...expected,
          iOpt: 1,
          nOpt: 1,
          d: "1.00",
          dOpt: "1.00",
          dEdge: "1.00",
        },
        update,
        select: { id: true },
      })
    );
    const row = await sqClient.numRow.findUnique({ where });
    const all = await sqClient.numRow.findMany({ orderBy: { id: "asc" } });
    const storage = await sqClient.$queryRaw<{
      bt: string;
      it: string;
      nt: string;
      opt: string;
    }>(
      sql`SELECT typeof("b") AS "bt", typeof("i") AS "it", typeof("n") AS "nt", typeof("bOpt") AS "opt" FROM "numRow" WHERE "id" = 'r1'`
    );
    const unchanged =
      row &&
      rowsEqual(normalizeLiveRow(row), expected) &&
      all.length === 2 &&
      all[0] &&
      rowsEqual(normalizeLiveRow(all[0]), expected) &&
      all[1] &&
      rowsEqual(normalizeLiveRow(all[1]), seed.r2) &&
      storage.length === 1 &&
      storage[0]?.bt === "integer" &&
      storage[0].it === "integer" &&
      storage[0].nt === "real" &&
      storage[0].opt === "integer";
    outcomes.push(
      isObservedProductionError(result)
        ? result
        : unchanged
          ? result
          : "row or storage changed"
    );
  }
  return outcomes;
}

async function oidUpsertBoundary() {
  const { pglite } = await ensureNumEnv();
  const ns = "num_oid_upsert_reg";
  await pglite.exec(`CREATE SCHEMA IF NOT EXISTS "${ns}"`);
  const oidRow = s
    .model({
      id: s.string().id(),
      ref: s.int(PG.INT.OID),
    })
    .map("oid_row");
  const oidClient = createClient({
    schema: { oidRow },
    driver: new PGliteDriver({ client: pglite, namespace: ns }),
  });
  try {
    await push(oidClient);
    await oidClient.oidRow.create({ data: { id: "o1", ref: 1 } });

    const result = await rangeOutcome(() =>
      oidClient.oidRow.upsert({
        where: { id: "o1" },
        create: { id: "o1", ref: 0 },
        update: { ref: { decrement: 2 } },
      })
    );
    const reread = await oidClient.oidRow.findUnique({
      where: { id: "o1" },
    });
    return [
      isObservedProductionError(result)
        ? result
        : reread?.ref === 1
          ? result
          : "OID changed",
    ];
  } finally {
    await oidClient.$disconnect();
    await pglite.exec(`DROP SCHEMA IF EXISTS "${ns}" CASCADE`);
  }
}

test("PostgreSQL native upsert on SMALLINT and pg_catalog.int2 accepts wider INTEGER operand when result fits SMALLINT", async () => {
  const { pglite } = await ensureNumEnv();
  const ns = "num_smallint_upsert_reg";
  await pglite.exec(`CREATE SCHEMA IF NOT EXISTS "${ns}"`);
  const smallRow = s
    .model({
      id: s.string().id(),
      score: s.int(PG.INT.SMALLINT),
      alt: s.int({ db: "pg", type: "pg_catalog.int2" }),
    })
    .map("small_row");
  const smallClient = createClient({
    schema: { smallRow },
    driver: new PGliteDriver({ client: pglite, namespace: ns }),
  });
  try {
    await pglite.exec(
      `CREATE TABLE "${ns}"."small_row" ("id" TEXT PRIMARY KEY, "score" SMALLINT NOT NULL, "alt" pg_catalog.int2 NOT NULL)`
    );
    await smallClient.smallRow.create({
      data: { id: "s1", score: 20_000, alt: 20_000 },
    });

    const upserted = await smallClient.smallRow.upsert({
      where: { id: "s1" },
      create: { id: "s1", score: 0, alt: 0 },
      update: { score: { decrement: 40_000 }, alt: { decrement: 40_000 } },
    });
    expect(upserted.score).toBe(-20_000);
    expect(upserted.alt).toBe(-20_000);

    const reread = await smallClient.smallRow.findUnique({
      where: { id: "s1" },
    });
    expect(reread?.score).toBe(-20_000);
    expect(reread?.alt).toBe(-20_000);
  } finally {
    await smallClient.$disconnect();
    await pglite.exec(`DROP SCHEMA IF EXISTS "${ns}" CASCADE`);
  }
});

test("PostgreSQL native upsert on BIGINT-backed Int rejects unsafe-integer overflow even with ID-only projection", async () => {
  const { pglite } = await ensureNumEnv();
  const ns = "num_bigint_int_upsert_reg";
  await pglite.exec(`CREATE SCHEMA IF NOT EXISTS "${ns}"`);
  const wideRow = s
    .model({
      id: s.string().id(),
      score: s.int(PG.BIGINT.BIGINT),
      opt: s.int(PG.BIGINT.BIGINT).nullable(),
    })
    .map("wide_int_row");
  const wideClient = createClient({
    schema: { wideRow },
    driver: new PGliteDriver({ client: pglite, namespace: ns }),
  });
  try {
    await push(wideClient);
    await wideClient.wideRow.create({
      data: { id: "w1", score: 2_000_000_000, opt: null },
    });

    // Safe >32-bit increment and nullable NULL arithmetic succeed cleanly.
    const ok = await wideClient.wideRow.upsert({
      where: { id: "w1" },
      create: { id: "w1", score: 0, opt: null },
      update: { score: { increment: 1_000_000_000 }, opt: { increment: 5 } },
    });
    expect(ok.score).toBe(3_000_000_000);
    expect(ok.opt).toBeNull();

    // Overflow past Number.MAX_SAFE_INTEGER with ID-only projection must reject
    // before persisting so subsequent reads never fail decodeInt.
    await expect(
      wideClient.wideRow.upsert({
        where: { id: "w1" },
        create: { id: "w1", score: 0, opt: null },
        update: { score: { multiply: 5_000_000 } },
        select: { id: true },
      })
    ).rejects.toMatchObject({ code: VibORMErrorCode.QUERY_OUT_OF_RANGE });

    const reread = await wideClient.wideRow.findUnique({
      where: { id: "w1" },
    });
    expect(reread?.score).toBe(3_000_000_000);
    expect(reread?.opt).toBeNull();
  } finally {
    await wideClient.$disconnect();
    await pglite.exec(`DROP SCHEMA IF EXISTS "${ns}" CASCADE`);
  }
});

test('PostgreSQL native upsert on quoted custom domains ("INT2" over SMALLINT, "INT2"/"INT8" over BIGINT) enforces exact arithmetic and safe-int bounds', async () => {
  const { pglite } = await ensureNumEnv();
  const ns = "num_quoted_domains_reg";
  await pglite.exec(`CREATE SCHEMA IF NOT EXISTS "${ns}"`);
  await pglite.exec(`CREATE DOMAIN "${ns}"."SMALL_D" AS SMALLINT`);
  await pglite.exec(`CREATE DOMAIN "${ns}"."INT2" AS BIGINT`);
  await pglite.exec(`CREATE DOMAIN "${ns}"."INT8" AS BIGINT`);
  const domainRow = s
    .model({
      id: s.string().id(),
      smallD: s.int({ db: "pg", type: '"SMALL_D"' }),
      bigInt2: s.int({ db: "pg", type: '"INT2"' }),
      bigInt8: s.int({ db: "pg", type: '"INT8"' }),
    })
    .map("domain_row");
  const domainClient = createClient({
    schema: { domainRow },
    driver: new PGliteDriver({ client: pglite, namespace: ns }),
  });
  try {
    await pglite.exec(
      `CREATE TABLE "${ns}"."domain_row" ("id" TEXT PRIMARY KEY, "smallD" "${ns}"."SMALL_D" NOT NULL, "bigInt2" "${ns}"."INT2" NOT NULL, "bigInt8" "${ns}"."INT8" NOT NULL)`
    );
    await domainClient.domainRow.create({
      data: {
        id: "d1",
        smallD: 20_000,
        bigInt2: 3_000_000_000,
        bigInt8: 2_000_000_000,
      },
    });

    // SMALLINT-backed domain accepts wider operand (40_000) when result fits SMALLINT,
    // and BIGINT-backed "INT2" domain preserves 64-bit safe-integer arithmetic.
    const upserted = await domainClient.domainRow.upsert({
      where: { id: "d1" },
      create: { id: "d1", smallD: 0, bigInt2: 0, bigInt8: 0 },
      update: {
        smallD: { decrement: 40_000 },
        bigInt2: { increment: 1 },
      },
    });
    expect(upserted.smallD).toBe(-20_000);
    expect(upserted.bigInt2).toBe(3_000_000_001);

    // BIGINT-backed "INT8" domain rejects unsafe-integer overflow even with ID-only projection.
    await expect(
      domainClient.domainRow.upsert({
        where: { id: "d1" },
        create: { id: "d1", smallD: 0, bigInt2: 0, bigInt8: 0 },
        update: { bigInt8: { multiply: 5_000_000 } },
        select: { id: true },
      })
    ).rejects.toMatchObject({ code: VibORMErrorCode.QUERY_OUT_OF_RANGE });

    const reread = await domainClient.domainRow.findUnique({
      where: { id: "d1" },
    });
    expect(reread?.smallD).toBe(-20_000);
    expect(reread?.bigInt2).toBe(3_000_000_001);
    expect(reread?.bigInt8).toBe(2_000_000_000);
  } finally {
    await domainClient.$disconnect();
    await pglite.exec(`DROP SCHEMA IF EXISTS "${ns}" CASCADE`);
  }
});

// =============================================================================
// 2. Advanced Decimal Seam Oracle (`src/query-engine/raptor3/shared/decimal.ts`)
//    Covers decimal arrays (`decimalMembers`, `decodeDecimalList`), column-ref
//    domain checks (`sameDecimalDomain`), exact divide-by-zero (`dividesByZero`),
//    widened `_sum` + `having` (`decimalSumOperand`, `decodeDecimalScalar`),
//    and internal decimal decoding on live PGlite + SQLite3.
// =============================================================================

const decLedgerModel = s
  .model({
    id: s.string().id(),
    bucket: s.string(),
    amount: s.decimal({ precision: 6, scale: 2 }),
    budget: s.decimal({ precision: 6, scale: 2 }),
    wideAmount: s.decimal({ precision: 10, scale: 4 }),
    amounts: s.decimal({ precision: 6, scale: 2 }).array(),
    tagKey: s.decimal({ precision: 6, scale: 2 }).unique(),
  })
  .map("dec_seam_ledger");

const decSeamSchema = { ledger: decLedgerModel };

interface DecSeamRowSpec {
  readonly bucket: "a" | "b";
  readonly amountCents: number; // -999999..999999 (precision 6, scale 2 -> -9999.99..9999.99)
  readonly budgetCents: number;
  readonly listCents: readonly number[];
}

type DecSeamScenario =
  | {
      readonly kind: "decimalArraysAndFilters";
      readonly rows: readonly DecSeamRowSpec[];
      readonly targetCents: number;
    }
  | {
      readonly kind: "widenedSumAndHaving";
      readonly rows: readonly DecSeamRowSpec[];
      readonly thresholdCents: number;
      readonly op: "gt" | "gte" | "equals" | "lt";
    }
  | {
      readonly kind: "columnRefSameAndMismatchedDomain";
      readonly rows: readonly DecSeamRowSpec[];
    }
  | {
      readonly kind: "divideByZeroSpellings";
      readonly rows: readonly DecSeamRowSpec[];
      readonly zeroSpelling: "0" | "0.00" | "-0.00";
      readonly viaUpdateMany: boolean;
    }
  | {
      readonly kind: "uniqueDecimalCursorAndInternalDecode";
      readonly rows: readonly DecSeamRowSpec[];
    };

function centsToDecimalString(cents: number): string {
  const neg = cents < 0;
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

function centsToBigIntSumString(totalCents: bigint): string {
  const neg = totalCents < 0n;
  const abs = neg ? -totalCents : totalCents;
  const whole = abs / 100n;
  const frac = String(abs % 100n).padStart(2, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

const LEADING_ZEROS_RE = /^0+(?=\d)/;

function normalizeDecValue(v: unknown): string {
  if (v === null || v === undefined) return "null";
  const raw = String(v);
  // Canonicalize trailing fractional zeros to fixed scale 2 for parity comparison.
  const neg = raw.startsWith("-");
  const body = neg ? raw.slice(1) : raw;
  const [w = "0", f = ""] = body.split(".");
  const normW = w.replace(LEADING_ZEROS_RE, "") || "0";
  const normF = f.padEnd(2, "0").slice(0, 2);
  if (normW === "0" && normF === "00") return "0.00";
  return `${neg ? "-" : ""}${normW}.${normF}`;
}

const decRowSpecArb: fc.Arbitrary<DecSeamRowSpec> = fc.record({
  bucket: fc.constantFrom<"a" | "b">("a", "b"),
  // Include high magnitudes (> 5000.00) so sums of 3+ rows overflow precision 6 (9999.99)
  amountCents: fc.oneof(
    fc.integer({ min: -999_999, max: 999_999 }),
    fc.integer({ min: 600_000, max: 999_999 }),
    fc.integer({ min: -999_999, max: -600_000 })
  ),
  budgetCents: fc.integer({ min: -999_999, max: 999_999 }),
  listCents: fc.array(fc.constantFrom(-1250, 0, 100, 1250, 999_999), {
    minLength: 0,
    maxLength: 4,
  }),
});

const decRowSpecsArb: fc.Arbitrary<readonly DecSeamRowSpec[]> = fc.array(
  decRowSpecArb,
  { minLength: 3, maxLength: 5 }
);

const EMPTY_CENTS: readonly number[] = [];

const widenedRowsArb: fc.Arbitrary<readonly DecSeamRowSpec[]> = fc.tuple(
  fc.record({
    bucket: fc.constant<"a" | "b">("a"),
    amountCents: fc.integer({ min: 550_000, max: 999_999 }),
    budgetCents: fc.constant(0),
    listCents: fc.constant(EMPTY_CENTS),
  }),
  fc.record({
    bucket: fc.constant<"a" | "b">("a"),
    amountCents: fc.integer({ min: 550_000, max: 999_999 }),
    budgetCents: fc.constant(0),
    listCents: fc.constant(EMPTY_CENTS),
  }),
  fc.record({
    bucket: fc.constant<"a" | "b">("a"),
    amountCents: fc.integer({ min: 550_000, max: 999_999 }),
    budgetCents: fc.constant(0),
    listCents: fc.constant(EMPTY_CENTS),
  }),
  fc.record({
    bucket: fc.constant<"a" | "b">("b"),
    amountCents: fc.integer({ min: -500_000, max: 500_000 }),
    budgetCents: fc.constant(0),
    listCents: fc.constant(EMPTY_CENTS),
  })
);

const decSeamHistoryArb: fc.Arbitrary<DecSeamScenario> = fc.oneof(
  fc.record({
    kind: fc.constant("decimalArraysAndFilters" as const),
    rows: decRowSpecsArb,
    targetCents: fc.constantFrom(-1250, 0, 100, 1250, 999_999),
  }),
  fc.record({
    kind: fc.constant("widenedSumAndHaving" as const),
    rows: widenedRowsArb,
    thresholdCents: fc.oneof(
      fc.integer({ min: -100_000, max: 2_500_000 }),
      fc.constant(1_500_000)
    ),
    op: fc.constantFrom<"gt" | "gte" | "equals" | "lt">(
      "gt",
      "gte",
      "equals",
      "lt"
    ),
  }),
  fc.record({
    kind: fc.constant("columnRefSameAndMismatchedDomain" as const),
    rows: decRowSpecsArb,
  }),
  fc.record({
    kind: fc.constant("divideByZeroSpellings" as const),
    rows: decRowSpecsArb,
    zeroSpelling: fc.constantFrom<"0" | "0.00" | "-0.00">("0", "0.00", "-0.00"),
    viaUpdateMany: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("uniqueDecimalCursorAndInternalDecode" as const),
    rows: decRowSpecsArb,
  })
);

let decSeamEnvPromise: Promise<{
  pgClient: VibORMClient<VibORMConfig<typeof decSeamSchema>>;
  sqClient: VibORMClient<VibORMConfig<typeof decSeamSchema>>;
  sqDriver: SQLite3Driver;
}> | null = null;

function ensureDecSeamEnv() {
  if (!decSeamEnvPromise) {
    decSeamEnvPromise = (async () => {
      const { pglite } = await ensureNumEnv();
      const ns = "num_dec_seam";
      await pglite.exec(`DROP SCHEMA IF EXISTS "${ns}" CASCADE`);
      await pglite.exec(`CREATE SCHEMA "${ns}"`);
      const pgDriver = new PGliteDriver({ client: pglite, namespace: ns });
      const sqDriver = new SQLite3Driver();
      const pgClient = createClient({
        schema: decSeamSchema,
        driver: pgDriver,
      });
      const sqClient = createClient({
        schema: decSeamSchema,
        driver: sqDriver,
      });
      await push(pgClient);
      await push(sqClient);
      return { pgClient, sqClient, sqDriver };
    })();
  }
  return decSeamEnvPromise;
}

afterAll(async () => {
  if (decSeamEnvPromise) {
    const env = await decSeamEnvPromise;
    await env.sqDriver.disconnect();
  }
});

function decRowId(idx: number): string {
  return `dl-${idx}`;
}

function expectedDecSeamOutcome(h: DecSeamScenario): Record<string, unknown> {
  const indexed = h.rows.map((r, idx) => ({ ...r, id: decRowId(idx) }));
  switch (h.kind) {
    case "decimalArraysAndFilters": {
      const targetStr = centsToDecimalString(h.targetCents);
      const hasIds = indexed
        .filter((r) => r.listCents.includes(h.targetCents))
        .map((r) => r.id)
        .sort();
      const hasEveryIds = indexed
        .filter(
          (r) =>
            r.listCents.includes(h.targetCents) && r.listCents.includes(100)
        )
        .map((r) => r.id)
        .sort();
      const hasSomeIds = indexed
        .filter(
          (r) =>
            r.listCents.includes(h.targetCents) || r.listCents.includes(-1250)
        )
        .map((r) => r.id)
        .sort();
      const roundtripLists = [...indexed]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((r) => ({
          id: r.id,
          amounts: r.listCents.map(centsToDecimalString),
        }));
      return {
        targetStr,
        roundtripLists,
        hasIds,
        hasEveryIds,
        hasSomeIds,
      };
    }
    case "widenedSumAndHaving": {
      const byBucket = new Map<"a" | "b", bigint>();
      for (const r of indexed) {
        byBucket.set(
          r.bucket,
          (byBucket.get(r.bucket) ?? 0n) + BigInt(r.amountCents)
        );
      }
      const totalAll = indexed.reduce(
        (sum, r) => sum + BigInt(r.amountCents),
        0n
      );
      const thr = BigInt(h.thresholdCents);
      const bucketsPassing = [...byBucket.entries()]
        .filter(([, sum]) => {
          if (h.op === "gt") return sum > thr;
          if (h.op === "gte") return sum >= thr;
          if (h.op === "lt") return sum < thr;
          return sum === thr;
        })
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([bucket, sum]) => ({
          bucket,
          sum: centsToBigIntSumString(sum),
        }));
      return {
        aggregateSum: centsToBigIntSumString(totalAll),
        bucketsPassing,
      };
    }
    case "columnRefSameAndMismatchedDomain": {
      const matchingIds = indexed
        .filter((r) => r.amountCents > r.budgetCents)
        .map((r) => r.id)
        .sort();
      return {
        matchingIds,
        mismatchedRefused: true,
      };
    }
    case "divideByZeroSpellings": {
      return {
        refused: true,
        unchangedAmount: centsToDecimalString(indexed[0]!.amountCents),
      };
    }
    case "uniqueDecimalCursorAndInternalDecode": {
      const sortedIds = indexed.map((r) => r.id);
      return {
        afterCursorIds: sortedIds.slice(1),
        directTagLookupId: indexed[1]!.id,
        updatedAmount: centsToDecimalString(
          indexed[0]!.amountCents > 0
            ? indexed[0]!.amountCents - 100
            : indexed[0]!.amountCents + 100
        ),
      };
    }
    default: {
      const _exhaustive: never = h;
      throw new Error(
        `Unexpected decimal seam scenario: ${String(_exhaustive)}`
      );
    }
  }
}

async function runDecSeamOnClient(
  client: VibORMClient<VibORMConfig<typeof decSeamSchema>>,
  h: DecSeamScenario
): Promise<Record<string, unknown>> {
  await client.ledger.deleteMany();
  for (let i = 0; i < h.rows.length; i += 1) {
    const r = h.rows[i]!;
    await client.ledger.create({
      data: {
        id: decRowId(i),
        bucket: r.bucket,
        amount: centsToDecimalString(r.amountCents),
        budget: centsToDecimalString(r.budgetCents),
        wideAmount: `${centsToDecimalString(r.amountCents)}00`,
        amounts: r.listCents.map(centsToDecimalString),
        tagKey: centsToDecimalString((i + 1) * 100 + 25),
      },
    });
  }

  if (h.kind === "decimalArraysAndFilters") {
    const targetStr = centsToDecimalString(h.targetCents);
    const allRows = await client.ledger.findMany({
      orderBy: { id: "asc" },
      select: { id: true, amounts: true },
    });
    const hasRows = await client.ledger.findMany({
      where: { amounts: { has: targetStr } },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    const hasEveryRows = await client.ledger.findMany({
      where: { amounts: { hasEvery: [targetStr, "1.00"] } },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    const hasSomeRows = await client.ledger.findMany({
      where: { amounts: { hasSome: [targetStr, "-12.50"] } },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    return {
      targetStr,
      roundtripLists: allRows.map((r) => ({
        id: r.id,
        amounts: r.amounts.map(normalizeDecValue),
      })),
      hasIds: hasRows.map((r) => r.id),
      hasEveryIds: hasEveryRows.map((r) => r.id),
      hasSomeIds: hasSomeRows.map((r) => r.id),
    };
  }

  if (h.kind === "widenedSumAndHaving") {
    const agg = await client.ledger.aggregate({
      _sum: { amount: true },
    });
    const thrStr = centsToDecimalString(h.thresholdCents);
    const grouped = await client.ledger.groupBy({
      by: ["bucket"],
      _sum: { amount: true },
      having: {
        amount: {
          _sum: { [h.op]: thrStr },
        },
      },
      orderBy: { bucket: "asc" },
    });
    return {
      aggregateSum: normalizeDecValue(agg._sum.amount),
      bucketsPassing: grouped.map((g) => ({
        bucket: g.bucket,
        sum: normalizeDecValue(g._sum.amount),
      })),
    };
  }

  if (h.kind === "columnRefSameAndMismatchedDomain") {
    const matching = await client.ledger.findMany({
      where: {
        amount: { gt: ({ fields }) => fields.budget },
      },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    let mismatchedRefused = false;
    try {
      await client.ledger.findMany({
        where: {
          amount: { gt: ({ fields }) => fields.wideAmount },
        },
        select: { id: true },
      });
    } catch {
      mismatchedRefused = true;
    }
    return {
      matchingIds: matching.map((r) => r.id),
      mismatchedRefused,
    };
  }

  if (h.kind === "divideByZeroSpellings") {
    const targetId = decRowId(0);
    let refused = false;
    try {
      if (h.viaUpdateMany) {
        await client.ledger.updateMany({
          where: { id: targetId },
          data: { amount: { divide: h.zeroSpelling } },
        });
      } else {
        await client.ledger.update({
          where: { id: targetId },
          data: { amount: { divide: h.zeroSpelling } },
        });
      }
    } catch {
      refused = true;
    }
    const reread = await client.ledger.findUnique({
      where: { id: targetId },
      select: { amount: true },
    });
    return {
      refused,
      unchangedAmount: normalizeDecValue(reread?.amount),
    };
  }

  // uniqueDecimalCursorAndInternalDecode
  const afterCursor = await client.ledger.findMany({
    cursor: { tagKey: centsToDecimalString(125) },
    skip: 1,
    orderBy: { tagKey: "asc" },
    select: { id: true },
  });
  const direct = await client.ledger.findUnique({
    where: { tagKey: centsToDecimalString(225) },
    select: { id: true },
  });
  const delta = h.rows[0]!.amountCents > 0 ? "-1.00" : "1.00";
  const updated = await client.ledger.update({
    where: { tagKey: centsToDecimalString(125) },
    data: { amount: { increment: delta } },
    select: { amount: true },
  });
  return {
    afterCursorIds: afterCursor.map((r) => r.id),
    directTagLookupId: direct?.id ?? null,
    updatedAmount: normalizeDecValue(updated.amount),
  };
}

oracleProperty<DecSeamScenario, Record<string, unknown>>({
  id: "viborm.decimals.lists-refs-and-widened-aggregates",
  law: {
    statement:
      "On PGlite and SQLite3, exact decimal arrays, cross-column domain checks, widened _sum aggregates with having filters, divide-by-zero refusals, and unique decimal cursors/updates match an exact BigInt reference model.",
    authority:
      "src/validation/AGENTS.md — fixed-decimal codec; src/query-engine/raptor3/shared/decimal.ts",
    limits:
      "Covers precision 6 scale 2 scalar/array columns and precision 10 scale 4 mismatch column on live PGlite and SQLite3.",
  },
  owns: [
    "src/query-engine/raptor3/shared/decimal.ts",
    "src/validation/primitives/decimal-codec.ts",
  ],
  histories: {
    arbitrary: decSeamHistoryArb,
    runs: 40,
    fixedSeeds: [20_261_217],
    states: [
      "decimalArraysAndFilters",
      "widenedSumAndHaving",
      "columnRefSameAndMismatchedDomain",
      "divideByZeroSpellings",
      "uniqueDecimalCursorAndInternalDecode",
    ],
    constructed: [
      {
        name: "dec-arrays-and-filters",
        enters: ["decimalArraysAndFilters"],
        build: () => ({
          kind: "decimalArraysAndFilters" as const,
          rows: [
            {
              bucket: "a" as const,
              amountCents: 100,
              budgetCents: 50,
              listCents: [100, 1250],
            },
            {
              bucket: "b" as const,
              amountCents: -200,
              budgetCents: 0,
              listCents: [-1250, 0],
            },
            {
              bucket: "a" as const,
              amountCents: 300,
              budgetCents: 300,
              listCents: [999_999, 100],
            },
          ],
          targetCents: 1250,
        }),
      },
      {
        name: "dec-widened-sum-and-having",
        enters: ["widenedSumAndHaving"],
        build: () => ({
          kind: "widenedSumAndHaving" as const,
          rows: [
            {
              bucket: "a" as const,
              amountCents: 900_055,
              budgetCents: 0,
              listCents: EMPTY_CENTS,
            },
            {
              bucket: "a" as const,
              amountCents: 900_055,
              budgetCents: 0,
              listCents: EMPTY_CENTS,
            },
            {
              bucket: "a" as const,
              amountCents: 900_055,
              budgetCents: 0,
              listCents: EMPTY_CENTS,
            },
            {
              bucket: "b" as const,
              amountCents: 10_000,
              budgetCents: 0,
              listCents: EMPTY_CENTS,
            },
          ],
          thresholdCents: 2_000_000,
          op: "gt" as const,
        }),
      },
      {
        name: "dec-column-ref-domain-check",
        enters: ["columnRefSameAndMismatchedDomain"],
        build: () => ({
          kind: "columnRefSameAndMismatchedDomain" as const,
          rows: [
            {
              bucket: "a" as const,
              amountCents: 500,
              budgetCents: 400,
              listCents: EMPTY_CENTS,
            },
            {
              bucket: "a" as const,
              amountCents: 300,
              budgetCents: 300,
              listCents: EMPTY_CENTS,
            },
            {
              bucket: "b" as const,
              amountCents: -100,
              budgetCents: -200,
              listCents: EMPTY_CENTS,
            },
          ],
        }),
      },
      {
        name: "dec-divide-by-zero-spellings",
        enters: ["divideByZeroSpellings"],
        build: () => ({
          kind: "divideByZeroSpellings" as const,
          rows: [
            {
              bucket: "a" as const,
              amountCents: 12_345,
              budgetCents: 0,
              listCents: EMPTY_CENTS,
            },
            {
              bucket: "b" as const,
              amountCents: 0,
              budgetCents: 0,
              listCents: EMPTY_CENTS,
            },
            {
              bucket: "a" as const,
              amountCents: -500,
              budgetCents: 0,
              listCents: EMPTY_CENTS,
            },
          ],
          zeroSpelling: "0.00" as const,
          viaUpdateMany: false,
        }),
      },
      {
        name: "dec-unique-cursor-and-internal-decode",
        enters: ["uniqueDecimalCursorAndInternalDecode"],
        build: () => ({
          kind: "uniqueDecimalCursorAndInternalDecode" as const,
          rows: [
            {
              bucket: "a" as const,
              amountCents: 500,
              budgetCents: 0,
              listCents: EMPTY_CENTS,
            },
            {
              bucket: "b" as const,
              amountCents: 600,
              budgetCents: 0,
              listCents: EMPTY_CENTS,
            },
            {
              bucket: "a" as const,
              amountCents: 700,
              budgetCents: 0,
              listCents: EMPTY_CENTS,
            },
          ],
        }),
      },
    ],
  },
  label: (h) => h.kind,
  model: expectedDecSeamOutcome,
  driver: async (h, observe) => {
    const { pgClient, sqClient } = await ensureDecSeamEnv();
    try {
      observe("pglite", await runDecSeamOnClient(pgClient, h));
    } catch (error) {
      observe("pglite", observeProductionError(error));
    }
    try {
      observe("sqlite3", await runDecSeamOnClient(sqClient, h));
    } catch (error) {
      observe("sqlite3", observeProductionError(error));
    }
  },
  check: (_h, trace, expected) => {
    for (const dialect of ["pglite", "sqlite3"] as const) {
      const obs = trace.find((o) => o.checkpoint === dialect);
      if (!obs) {
        return violation(
          dialect,
          `missing observation for ${dialect}`,
          "decimal seam exactness holds"
        );
      }
      if (isObservedProductionError(obs.value)) {
        return violation(
          dialect,
          `unexpected production error on ${dialect}: ${formatObservedProductionError(obs.value)}`,
          "decimal seam exactness holds"
        );
      }
      const d = differs(
        dialect,
        "decimal seam exactness holds",
        obs.value,
        expected
      );
      if (d) return d;
    }
    return pass;
  },
  reached: (h, trace) =>
    trace.some((o) => isObservedProductionError(o.value)) ? [] : [h.kind],
  calibrations: [
    {
      name: "rejects widened _sum overflow truncation",
      law: "decimal seam exactness holds",
      history: { constructed: "dec-widened-sum-and-having" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  aggregateSum: "9999.99",
                },
              }
            : o
        ),
    },
    {
      name: "rejects silent acceptance of mismatched decimal domain comparison",
      law: "decimal seam exactness holds",
      history: { constructed: "dec-column-ref-domain-check" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sqlite3"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  mismatchedRefused: false,
                },
              }
            : o
        ),
    },
    {
      name: "rejects missing decimal array element in filter result",
      law: "decimal seam exactness holds",
      history: { constructed: "dec-arrays-and-filters" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  hasIds: [],
                },
              }
            : o
        ),
    },
    {
      name: "rejects unexpected production error on decimal seam",
      law: "decimal seam exactness holds",
      history: { constructed: "dec-arrays-and-filters" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: observeProductionError(new Error("simulated-dec-fault")),
              }
            : o
        ),
    },
  ],
});
