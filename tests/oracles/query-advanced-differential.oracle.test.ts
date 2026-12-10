import {
  createClient,
  type VibORMClient,
  type VibORMConfig,
} from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import { pushV1 as push } from "@migrations/push-v1";
import { DbNull, s } from "@schema";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import fc from "fast-check";

/**
 * Oracle Suite — Advanced Multi-Dialect Query Differential
 * (`PGlite === SQLite3 === Pure JS Reference Model`).
 *
 * Covers surfaces outside `query-differential.oracle.test.ts` and Raptor 3 G4:
 * 1. `aggregate` (`_count`, `_sum`, `_avg`, `_min`, `_max`) & `groupBy`
 *    (single/multi-column including NULL keys, `where`, `having`, aggregate
 *    `orderBy`, `take`/`skip`) over randomized datasets with NULLs, negatives,
 *    zeros, fixed-scale `Decimal(12,2)`, dates, and Unicode strings.
 * 2. Cursor pagination walks (forward positive `take`, backward negative `take`,
 *    `skip: 0|1|2`, multi-column `orderBy` with `nulls: "first" | "last"`),
 *    `distinct` with `orderBy`/`take`/`skip` (including `skip` without `take`),
 *    deep 3-level relational filters (`some`/`every`/`none`/`is`/`isNot` +
 *    `AND`/`OR`/`NOT` + empty lists + NULL FKs), and JSON path filters
 *    (`path`, `equals`, `string_contains`, `array_contains`, `DbNull` vs JSON
 *    `null` vs missing path, LIKE metacharacters).
 */

// =============================================================================
// Schema & Shared DB Harness (1 PGlite instance max for the whole file)
// =============================================================================

const dept = s.model({
  id: s.string().id(),
  name: s.string(),
  region: s.string().nullable(),
  entries: s.toMany(() => entry),
});

const entry = s.model({
  id: s.string().id(),
  deptId: s.string().nullable(),
  category: s.string().nullable(),
  active: s.boolean(),
  qty: s.int().nullable(),
  score: s.number().nullable(),
  amount: s.decimal({ precision: 12, scale: 2 }).nullable(),
  label: s.string().nullable(),
  createdAt: s.dateTime().nullable(),
  meta: s.json().nullable(),
  dept: s
    .toOne(() => dept)
    .fields("deptId")
    .references("id")
    .onDelete("setNull"),
  notes: s.toMany(() => note),
});

const note = s.model({
  id: s.string().id(),
  entryId: s.string(),
  text: s.string(),
  urgent: s.boolean(),
  entry: s
    .toOne(() => entry)
    .fields("entryId")
    .references("id")
    .onDelete("cascade"),
});

const advSchema = { dept, entry, note };

let sharedPglite: ReturnType<typeof openTestPGlite> | undefined;
let nsSeq = 0;

function getPglite() {
  if (sharedPglite === undefined) {
    sharedPglite = openTestPGlite();
  }
  return sharedPglite;
}

type AdvClient = VibORMClient<VibORMConfig<typeof advSchema>>;

interface PairEnv {
  readonly pgClient: AdvClient;
  readonly sqClient: AdvClient;
}

let aggEnvPromise: Promise<PairEnv> | undefined;
async function ensureAggEnv(): Promise<PairEnv> {
  if (aggEnvPromise === undefined) {
    aggEnvPromise = (async () => {
      const pg = getPglite();
      nsSeq += 1;
      const ns = `qadv_agg_${nsSeq}`;
      await pg.exec(`CREATE SCHEMA "${ns}";`);
      const pgClient = createClient({
        schema: advSchema,
        driver: new PGliteDriver({ client: pg, namespace: ns }),
      });
      const sqClient = createClient({
        schema: advSchema,
        driver: new SQLite3Driver(),
      });
      await push(pgClient);
      await push(sqClient);
      return { pgClient, sqClient };
    })();
  }
  return aggEnvPromise;
}

// =============================================================================
// 1. Aggregate & GroupBy Differential Oracle
// =============================================================================

interface GeneratedRow {
  readonly category: string | null;
  readonly active: boolean;
  readonly qty: number | null;
  readonly score: number | null;
  readonly amountCents: number | null; // integer cents -> exact Decimal(12,2)
  readonly label: string | null;
  readonly dayOffset: number | null; // offset from 2026-01-01T00:00:00Z
}

interface AggHistory {
  readonly rows: readonly GeneratedRow[];
  readonly filterMode: "all" | "activeOnly" | "nonNullQty" | "emptyMatch";
  readonly groupMode:
    | "byCategory"
    | "byCategoryActive"
    | "byCategoryHavingCountGte2"
    | "byCategoryHavingSumQtyGt0"
    | "byCategoryOrderByAgg"
    | "byActivePaged";
}

const DATE_BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0, 0);
const DAY_MS = 86_400_000;

function formatCents(cents: number): string {
  const neg = cents < 0;
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

const LEADING_ZEROES = /^0+(?=\d)/;

function normalizeDecimal(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  const str = String(val).trim();
  const neg = str.startsWith("-");
  const body = neg ? str.slice(1) : str;
  const [wRaw, fRaw = ""] = body.split(".");
  const w = wRaw!.replace(LEADING_ZEROES, "") || "0";
  const f = fRaw.slice(0, 2).padEnd(2, "0");
  const isZero = w === "0" && f === "00";
  return `${neg && !isZero ? "-" : ""}${w}.${f}`;
}

function roundFloat6(val: number | null | undefined): number | null {
  if (val === null || val === undefined) return null;
  return Math.round(val * 1_000_000) / 1_000_000;
}

const genRowArb: fc.Arbitrary<GeneratedRow> = fc.record({
  category: fc.constantFrom<string | null>("alpha", "beta", "gamma", null),
  active: fc.boolean(),
  qty: fc.oneof(
    fc.constant(null),
    fc.constant(0),
    fc.integer({ min: -50, max: 50 })
  ),
  score: fc.oneof(
    fc.constant(null),
    fc.constantFrom(-12.5, 0, 1.25, 3.5, 10.75)
  ),
  amountCents: fc.oneof(
    fc.constant(null),
    fc.constant(0),
    fc.integer({ min: -999_999, max: 999_999 })
  ),
  label: fc.constantFrom<string | null>(
    "apple",
    "banana",
    "Éclair",
    "100%_\\ok",
    null
  ),
  dayOffset: fc.oneof(fc.constant(null), fc.integer({ min: 0, max: 30 })),
});

const aggHistoryArb: fc.Arbitrary<AggHistory> = fc.record({
  rows: fc.array(genRowArb, { minLength: 0, maxLength: 10 }),
  filterMode: fc.constantFrom<AggHistory["filterMode"]>(
    "all",
    "activeOnly",
    "nonNullQty",
    "emptyMatch"
  ),
  groupMode: fc.constantFrom<AggHistory["groupMode"]>(
    "byCategory",
    "byCategoryActive",
    "byCategoryHavingCountGte2",
    "byCategoryHavingSumQtyGt0",
    "byCategoryOrderByAgg",
    "byActivePaged"
  ),
});

function whereOfFilterMode(mode: AggHistory["filterMode"]) {
  switch (mode) {
    case "all":
      return undefined;
    case "activeOnly":
      return { active: true };
    case "nonNullQty":
      return { qty: { not: null } };
    case "emptyMatch":
      return { id: "__no_such_row__" };
    default: {
      const exhaustive: never = mode;
      return exhaustive;
    }
  }
}

function filterRowsPure(
  rows: readonly GeneratedRow[],
  mode: AggHistory["filterMode"]
): GeneratedRow[] {
  if (mode === "all") return [...rows];
  if (mode === "activeOnly") return rows.filter((r) => r.active);
  if (mode === "nonNullQty") return rows.filter((r) => r.qty !== null);
  return [];
}

function compareNullableAsc<T extends string | number | boolean>(
  a: T | null,
  b: T | null
): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  if (typeof a === "boolean" && typeof b === "boolean") {
    return Number(a) - Number(b);
  }
  return a < b ? -1 : 1;
}

function computePureAggSummary(history: AggHistory) {
  const matched = filterRowsPure(history.rows, history.filterMode);
  const qtys = matched.flatMap((r) => (r.qty === null ? [] : [r.qty]));
  const scores = matched.flatMap((r) => (r.score === null ? [] : [r.score]));
  const cents = matched.flatMap((r) =>
    r.amountCents === null ? [] : [r.amountCents]
  );
  const cats = matched.flatMap((r) =>
    r.category === null ? [] : [r.category]
  );
  const days = matched.flatMap((r) =>
    r.dayOffset === null ? [] : [r.dayOffset]
  );

  const agg = {
    countAll: matched.length,
    countQty: qtys.length,
    countCategory: cats.length,
    sumQty: qtys.length === 0 ? null : qtys.reduce((a, b) => a + b, 0),
    avgQty:
      qtys.length === 0
        ? null
        : roundFloat6(qtys.reduce((a, b) => a + b, 0) / qtys.length),
    avgScore:
      scores.length === 0
        ? null
        : roundFloat6(scores.reduce((a, b) => a + b, 0) / scores.length),
    minQty: qtys.length === 0 ? null : Math.min(...qtys),
    maxQty: qtys.length === 0 ? null : Math.max(...qtys),
    sumAmount:
      cents.length === 0 ? null : formatCents(cents.reduce((a, b) => a + b, 0)),
    minAmount: cents.length === 0 ? null : formatCents(Math.min(...cents)),
    maxAmount: cents.length === 0 ? null : formatCents(Math.max(...cents)),
    minDate:
      days.length === 0
        ? null
        : new Date(DATE_BASE_MS + Math.min(...days) * DAY_MS).toISOString(),
    maxDate:
      days.length === 0
        ? null
        : new Date(DATE_BASE_MS + Math.max(...days) * DAY_MS).toISOString(),
  };

  // GroupBy
  const groupKey = (r: GeneratedRow): string => {
    if (history.groupMode === "byCategoryActive") {
      return `${r.category ?? "\0NULL"}\u0001${r.active ? "1" : "0"}`;
    }
    if (history.groupMode === "byActivePaged") {
      return r.active ? "1" : "0";
    }
    return r.category ?? "\0NULL";
  };

  const buckets = new Map<string, GeneratedRow[]>();
  for (const row of matched) {
    const k = groupKey(row);
    const list = buckets.get(k);
    if (list) list.push(row);
    else buckets.set(k, [row]);
  }

  let groups = [...buckets.values()].map((list) => {
    const first = list[0]!;
    const gQtys = list.flatMap((r) => (r.qty === null ? [] : [r.qty]));
    const gCents = list.flatMap((r) =>
      r.amountCents === null ? [] : [r.amountCents]
    );
    return {
      ...(history.groupMode === "byActivePaged"
        ? { active: first.active }
        : history.groupMode === "byCategoryActive"
          ? { category: first.category, active: first.active }
          : { category: first.category }),
      countAll: list.length,
      countQty: gQtys.length,
      sumQty: gQtys.length === 0 ? null : gQtys.reduce((a, b) => a + b, 0),
      minQty: gQtys.length === 0 ? null : Math.min(...gQtys),
      maxQty: gQtys.length === 0 ? null : Math.max(...gQtys),
      sumAmount:
        gCents.length === 0
          ? null
          : formatCents(gCents.reduce((a, b) => a + b, 0)),
    };
  });

  if (history.groupMode === "byCategoryHavingCountGte2") {
    groups = groups.filter((g) => g.countAll >= 2);
  } else if (history.groupMode === "byCategoryHavingSumQtyGt0") {
    groups = groups.filter((g) => g.sumQty !== null && g.sumQty > 0);
  }

  // Normalize group ordering deterministically for dialect-neutral comparison
  // (for `byActivePaged`, order by active asc then skip: 1, take: 1)
  if (history.groupMode === "byActivePaged") {
    groups.sort((a, b) =>
      compareNullableAsc(
        (a as { active: boolean }).active,
        (b as { active: boolean }).active
      )
    );
    groups = groups.slice(1, 2);
  } else if (history.groupMode === "byCategoryOrderByAgg") {
    groups.sort((a, b) => {
      if (b.countAll !== a.countAll) return b.countAll - a.countAll;
      return compareNullableAsc(
        (a as { category?: string | null }).category ?? null,
        (b as { category?: string | null }).category ?? null
      );
    });
  } else {
    groups.sort((a, b) => {
      const c1 = compareNullableAsc(
        (a as { category?: string | null }).category ?? null,
        (b as { category?: string | null }).category ?? null
      );
      if (c1 !== 0) return c1;
      return compareNullableAsc(
        (a as { active?: boolean }).active ?? null,
        (b as { active?: boolean }).active ?? null
      );
    });
  }

  return { agg, groups };
}

async function runAggOnClient(client: AdvClient, history: AggHistory) {
  await client.entry.deleteMany();
  if (history.rows.length > 0) {
    await client.entry.createMany({
      data: history.rows.map((r, i) => ({
        id: `r${String(i).padStart(2, "0")}`,
        deptId: null,
        category: r.category,
        active: r.active,
        qty: r.qty,
        score: r.score,
        amount: r.amountCents === null ? null : formatCents(r.amountCents),
        label: r.label,
        createdAt:
          r.dayOffset === null
            ? null
            : new Date(DATE_BASE_MS + r.dayOffset * DAY_MS),
        meta: DbNull,
      })),
    });
  }

  const where = whereOfFilterMode(history.filterMode);
  const rawAgg = await client.entry.aggregate({
    ...(where ? { where } : {}),
    _count: { _all: true, qty: true, category: true },
    _sum: { qty: true, amount: true },
    _avg: { qty: true, score: true },
    _min: { qty: true, amount: true, createdAt: true },
    _max: { qty: true, amount: true, createdAt: true },
  });

  const agg = {
    countAll: rawAgg._count._all,
    countQty: rawAgg._count.qty,
    countCategory: rawAgg._count.category,
    sumQty: rawAgg._sum.qty,
    avgQty: roundFloat6(rawAgg._avg.qty),
    avgScore: roundFloat6(rawAgg._avg.score),
    minQty: rawAgg._min.qty,
    maxQty: rawAgg._max.qty,
    sumAmount: normalizeDecimal(rawAgg._sum.amount),
    minAmount: normalizeDecimal(rawAgg._min.amount),
    maxAmount: normalizeDecimal(rawAgg._max.amount),
    minDate:
      rawAgg._min.createdAt instanceof Date
        ? rawAgg._min.createdAt.toISOString()
        : null,
    maxDate:
      rawAgg._max.createdAt instanceof Date
        ? rawAgg._max.createdAt.toISOString()
        : null,
  };

  let rawGroups: Record<string, any>[];
  if (history.groupMode === "byCategory") {
    rawGroups = (await client.entry.groupBy({
      by: ["category"],
      ...(where ? { where } : {}),
      _count: { _all: true, qty: true },
      _sum: { qty: true, amount: true },
      _min: { qty: true },
      _max: { qty: true },
    })) as Record<string, any>[];
  } else if (history.groupMode === "byCategoryActive") {
    rawGroups = (await client.entry.groupBy({
      by: ["category", "active"],
      ...(where ? { where } : {}),
      _count: { _all: true, qty: true },
      _sum: { qty: true, amount: true },
      _min: { qty: true },
      _max: { qty: true },
    })) as Record<string, any>[];
  } else if (history.groupMode === "byCategoryHavingCountGte2") {
    rawGroups = (await client.entry.groupBy({
      by: ["category"],
      ...(where ? { where } : {}),
      having: { id: { _count: { gte: 2 } } },
      _count: { _all: true, qty: true },
      _sum: { qty: true, amount: true },
      _min: { qty: true },
      _max: { qty: true },
    })) as Record<string, any>[];
  } else if (history.groupMode === "byCategoryHavingSumQtyGt0") {
    rawGroups = (await client.entry.groupBy({
      by: ["category"],
      ...(where ? { where } : {}),
      having: { qty: { _sum: { gt: 0 } } },
      _count: { _all: true, qty: true },
      _sum: { qty: true, amount: true },
      _min: { qty: true },
      _max: { qty: true },
    })) as Record<string, any>[];
  } else if (history.groupMode === "byCategoryOrderByAgg") {
    rawGroups = (await client.entry.groupBy({
      by: ["category"],
      ...(where ? { where } : {}),
      orderBy: [
        { _count: { id: "desc" } },
        { category: { sort: "asc", nulls: "first" } },
      ],
      _count: { _all: true, qty: true },
      _sum: { qty: true, amount: true },
      _min: { qty: true },
      _max: { qty: true },
    })) as Record<string, any>[];
  } else {
    rawGroups = (await client.entry.groupBy({
      by: ["active"],
      ...(where ? { where } : {}),
      orderBy: { active: "asc" },
      skip: 1,
      take: 1,
      _count: { _all: true, qty: true },
      _sum: { qty: true, amount: true },
      _min: { qty: true },
      _max: { qty: true },
    })) as Record<string, any>[];
  }

  const groups = rawGroups.map((g) => ({
    ...(history.groupMode === "byActivePaged"
      ? { active: g.active }
      : history.groupMode === "byCategoryActive"
        ? { category: g.category, active: g.active }
        : { category: g.category }),
    countAll: g._count._all,
    countQty: g._count.qty,
    sumQty: g._sum.qty,
    minQty: g._min.qty,
    maxQty: g._max.qty,
    sumAmount: normalizeDecimal(g._sum.amount),
  }));

  if (
    history.groupMode !== "byActivePaged" &&
    history.groupMode !== "byCategoryOrderByAgg"
  ) {
    groups.sort((a, b) => {
      const c1 = compareNullableAsc(
        (a as { category?: string | null }).category ?? null,
        (b as { category?: string | null }).category ?? null
      );
      if (c1 !== 0) return c1;
      return compareNullableAsc(
        (a as { active?: boolean }).active ?? null,
        (b as { active?: boolean }).active ?? null
      );
    });
  }

  return { agg, groups };
}

oracleProperty<AggHistory, unknown>({
  id: "viborm.query.aggregate-and-groupby-differential",
  law: {
    statement:
      "For any dataset containing NULLs, negatives, zeros, fixed-scale Decimal(12,2), dates, and Unicode strings, `aggregate` and `groupBy` (with `where`, `having`, `orderBy`, `take`/`skip`, and NULL group keys) return identical results on PGlite, SQLite3, and the pure JS reference model.",
    authority:
      "src/query-engine/raptor3/shared/query.ts & src/query-engine/result/groupby-fields.ts — cross-dialect aggregate/groupBy parity",
    limits:
      "IEEE-754 floating-point `_avg` is compared rounded to 6 decimal places; `_count`, `_sum`, `_min`, `_max`, and fixed-scale `Decimal(12,2)` are compared strictly.",
  },
  owns: [
    "src/query-engine/raptor3/shared/sql-queries.ts",
    "src/query-engine/raptor3/shared/query.ts",
    "src/query-engine/raptor3/shared/decimal.ts",
    "src/query-engine/raptor3/shared/terms.ts",
    "src/query-engine/raptor3/commands/index.ts",
  ],
  histories: {
    fixed: [
      {
        name: "empty-table-returns-zero-counts-and-null-aggregates",
        history: {
          rows: [],
          filterMode: "all",
          groupMode: "byCategory",
        },
      },
      {
        name: "all-null-nullable-columns-and-null-group-key",
        history: {
          rows: [
            {
              category: null,
              active: true,
              qty: null,
              score: null,
              amountCents: null,
              label: null,
              dayOffset: null,
            },
            {
              category: null,
              active: false,
              qty: null,
              score: null,
              amountCents: null,
              label: null,
              dayOffset: null,
            },
          ],
          filterMode: "all",
          groupMode: "byCategoryHavingCountGte2",
        },
      },
      {
        name: "mixed-decimals-negatives-and-having-sum-gt-zero",
        history: {
          rows: [
            {
              category: "alpha",
              active: true,
              qty: -10,
              score: -12.5,
              amountCents: -10_050,
              label: "Éclair",
              dayOffset: 1,
            },
            {
              category: "alpha",
              active: true,
              qty: 25,
              score: 3.5,
              amountCents: 25_075,
              label: "apple",
              dayOffset: 10,
            },
            {
              category: "beta",
              active: false,
              qty: -5,
              score: 0,
              amountCents: 0,
              label: "100%_\\ok",
              dayOffset: 5,
            },
            {
              category: null,
              active: true,
              qty: 4,
              score: 1.25,
              amountCents: 12_345,
              label: null,
              dayOffset: null,
            },
          ],
          filterMode: "all",
          groupMode: "byCategoryHavingSumQtyGt0",
        },
      },
    ],
    arbitrary: aggHistoryArb,
    fixedSeeds: [20_261_208],
    runs: 24,
    states: [
      "nullCategoryGroup",
      "havingFiltersGroups",
      "decimalAggregateNonNull",
      "emptyFilteredAggregate",
      "pagedGroupBy",
    ],
    constructed: [
      {
        name: "null-category-decimal-having",
        enters: [
          "nullCategoryGroup",
          "havingFiltersGroups",
          "decimalAggregateNonNull",
        ],
        bases: 2,
        build: (base) => ({
          rows: [
            ...base.rows
              .slice(0, 7)
              .map((r) =>
                r.category === null && r.qty !== null && r.qty < 0
                  ? { ...r, qty: 0 }
                  : r
              ),
            {
              category: null,
              active: true,
              qty: 10,
              score: 1.25,
              amountCents: 12_345,
              label: "apple",
              dayOffset: 1,
            },
            {
              category: "alpha",
              active: true,
              qty: 5,
              score: 3.5,
              amountCents: -250,
              label: "Éclair",
              dayOffset: 2,
            },
            {
              category: "beta",
              active: false,
              qty: -10,
              score: 0,
              amountCents: 0,
              label: null,
              dayOffset: null,
            },
          ],
          filterMode: "all",
          groupMode: "byCategoryHavingSumQtyGt0",
        }),
      },
      {
        name: "empty-filtered-aggregate",
        enters: ["emptyFilteredAggregate"],
        bases: 2,
        build: (base) => ({
          ...base,
          filterMode: "emptyMatch",
        }),
      },
      {
        name: "paged-group-by-active",
        enters: ["pagedGroupBy"],
        bases: 2,
        build: (base) => ({
          rows: [
            ...base.rows.slice(0, 8),
            {
              category: "alpha",
              active: false,
              qty: 1,
              score: 0,
              amountCents: 100,
              label: "apple",
              dayOffset: 0,
            },
            {
              category: "beta",
              active: true,
              qty: 2,
              score: 1.25,
              amountCents: 200,
              label: "banana",
              dayOffset: 1,
            },
          ],
          filterMode: "all",
          groupMode: "byActivePaged",
        }),
      },
    ],
  },
  reached: (history, trace) => {
    const pg = trace.find((o) => o.checkpoint === "pglite")?.value as
      | {
          readonly agg?: {
            readonly countAll?: number;
            readonly sumAmount?: string | null;
          };
          readonly groups?: ReadonlyArray<{
            readonly category?: string | null;
          }>;
        }
      | undefined;
    if (!pg?.agg || !Array.isArray(pg.groups)) return [];
    const out: string[] = [];
    if (
      pg.groups.some((g) => "category" in g && g.category === null)
    ) {
      out.push("nullCategoryGroup");
    }
    if (
      (history.groupMode === "byCategoryHavingCountGte2" ||
        history.groupMode === "byCategoryHavingSumQtyGt0") &&
      pg.groups.length > 0
    ) {
      out.push("havingFiltersGroups");
    }
    if (pg.agg.sumAmount !== null && pg.agg.sumAmount !== undefined) {
      out.push("decimalAggregateNonNull");
    }
    if (pg.agg.countAll === 0 && pg.groups.length === 0) {
      out.push("emptyFilteredAggregate");
    }
    if (history.groupMode === "byActivePaged" && pg.groups.length > 0) {
      out.push("pagedGroupBy");
    }
    return out;
  },
  model: computePureAggSummary,
  driver: async (history, observe) => {
    try {
      const { pgClient, sqClient } = await ensureAggEnv();
      const pgRes = await runAggOnClient(pgClient, history);
      const sqRes = await runAggOnClient(sqClient, history);
      observe("pglite", pgRes);
      observe("sqlite3", sqRes);
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_history, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `aggregate/groupBy oracle failed: ${String(err)}`,
        "aggregate/groupBy matches pure model"
      );
    }
    for (const dialect of ["pglite", "sqlite3"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} matches pure aggregate/groupBy model`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects wrong Decimal sum precision between dialects",
      law: "pglite matches pure aggregate/groupBy model",
      history: { fixed: "mixed-decimals-negatives-and-having-sum-gt-zero" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, any>),
                  agg: {
                    ...(o.value as Record<string, any>).agg,
                    sumAmount: "999.99",
                  },
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 2. Cursor Pagination, Distinct & Deep Relational / JSON Filters Oracle
// =============================================================================

interface FixedDept {
  readonly id: string;
  readonly name: string;
  readonly region: string | null;
}

interface FixedEntry {
  readonly id: string;
  readonly deptId: string | null;
  readonly category: string | null;
  readonly active: boolean;
  readonly qty: number | null;
  readonly meta: unknown; // undefined means DbNull
}

interface FixedNote {
  readonly id: string;
  readonly entryId: string;
  readonly text: string;
  readonly urgent: boolean;
}

const FIXED_DEPTS: readonly FixedDept[] = [
  { id: "d1", name: "Engineering", region: "eu" },
  { id: "d2", name: "Design", region: "us" },
  { id: "d3", name: "EmptyDept", region: null },
  { id: "d4", name: "Ops", region: "eu" },
];

const FIXED_ENTRIES: readonly FixedEntry[] = [
  {
    id: "e1",
    deptId: "d1",
    category: "alpha",
    active: true,
    qty: 10,
    meta: {
      theme: "dark",
      level: 2,
      pet: { name: "Fido", toys: ["ball", "rope"] },
      tags: ["admin", "beta"],
      literal: "100%_\\done",
      accent: "Éclair",
    },
  },
  {
    id: "e2",
    deptId: "d1",
    category: "alpha",
    active: false,
    qty: null,
    meta: {
      theme: "lightish",
      level: 5,
      pet: { name: "Rex", toys: ["bone"] },
      tags: ["user"],
      nullable: null,
    },
  },
  {
    id: "e3",
    deptId: "d2",
    category: "beta",
    active: true,
    qty: 10,
    meta: {
      theme: "dark-blue",
      level: 2,
      tags: ["beta", "ops"],
      literal: "plain",
    },
  },
  {
    id: "e4",
    deptId: "d2",
    category: "beta",
    active: true,
    qty: 30,
    meta: { theme: "solar", level: 1, tags: [] },
  },
  {
    id: "e5",
    deptId: "d4",
    category: null,
    active: false,
    qty: 5,
    meta: "string-root",
  },
  {
    id: "e6",
    deptId: null,
    category: null,
    active: true,
    qty: null,
    meta: undefined, // DbNull
  },
  {
    id: "e7",
    deptId: "d1",
    category: "gamma",
    active: false,
    qty: 20,
    meta: ["arr-a", "arr-b"],
  },
];

const FIXED_NOTES: readonly FixedNote[] = [
  { id: "n1", entryId: "e1", text: "urgent fix", urgent: true },
  { id: "n2", entryId: "e1", text: "follow up", urgent: false },
  { id: "n3", entryId: "e2", text: "critical", urgent: true },
  { id: "n4", entryId: "e3", text: "all urgent", urgent: true },
  // e4, e5, e6, e7 have NO notes (tests vacuous `every` and `none`!)
];

let richEnvPromise: Promise<PairEnv> | undefined;
async function ensureRichEnv(): Promise<PairEnv> {
  if (richEnvPromise === undefined) {
    richEnvPromise = (async () => {
      const pg = getPglite();
      nsSeq += 1;
      const ns = `qadv_rich_${nsSeq}`;
      await pg.exec(`CREATE SCHEMA "${ns}";`);
      const pgClient = createClient({
        schema: advSchema,
        driver: new PGliteDriver({ client: pg, namespace: ns }),
      });
      const sqClient = createClient({
        schema: advSchema,
        driver: new SQLite3Driver(),
      });
      for (const client of [pgClient, sqClient]) {
        await push(client);
        await client.dept.createMany({ data: [...FIXED_DEPTS] });
        await client.entry.createMany({
          data: FIXED_ENTRIES.map((e) => ({
            id: e.id,
            deptId: e.deptId,
            category: e.category,
            active: e.active,
            qty: e.qty,
            score: null,
            amount: null,
            label: null,
            createdAt: null,
            meta: e.meta === undefined ? DbNull : (e.meta as never),
          })),
        });
        await client.note.createMany({ data: [...FIXED_NOTES] });
      }
      return { pgClient, sqClient };
    })();
  }
  return richEnvPromise;
}

type AdvancedQuerySpec =
  | {
      readonly kind: "cursorWalk";
      readonly direction: "asc" | "desc";
      readonly nulls: "first" | "last";
      readonly pageSize: number;
      readonly backward: boolean;
      readonly extraSkip: 0 | 1;
    }
  | {
      readonly kind: "distinctWindow";
      readonly by: "category" | "active" | "category_active";
      readonly qtyDir: "asc" | "desc";
      readonly skip: 0 | 1 | 2;
      readonly take: number | null; // null tests skip-without-take!
    }
  | {
      readonly kind: "deepRelationalAndJson";
      readonly probe:
        | "dept-some-entry-some-urgent-note"
        | "dept-every-entry-every-urgent-note"
        | "dept-none-entry-with-non-urgent-note"
        | "entry-dept-is-null-vs-isNot-eu"
        | "json-path-equals-null-and-nested"
        | "json-string-and-array-filters"
        | "combined-and-or-not-relational-and-json";
    };

const advancedQueryArb: fc.Arbitrary<AdvancedQuerySpec> = fc.oneof(
  fc.record({
    kind: fc.constant("cursorWalk" as const),
    direction: fc.constantFrom<"asc" | "desc">("asc", "desc"),
    nulls: fc.constantFrom<"first" | "last">("first", "last"),
    pageSize: fc.integer({ min: 1, max: 4 }),
    backward: fc.boolean(),
    extraSkip: fc.constantFrom<0 | 1>(0, 1),
  }),
  fc.record({
    kind: fc.constant("distinctWindow" as const),
    by: fc.constantFrom<"category" | "active" | "category_active">(
      "category",
      "active",
      "category_active"
    ),
    qtyDir: fc.constantFrom<"asc" | "desc">("asc", "desc"),
    skip: fc.constantFrom<0 | 1 | 2>(0, 1, 2),
    take: fc.constantFrom<number | null>(null, 1, 2, 5),
  }),
  fc.record({
    kind: fc.constant("deepRelationalAndJson" as const),
    probe: fc.constantFrom(
      "dept-some-entry-some-urgent-note" as const,
      "dept-every-entry-every-urgent-note" as const,
      "dept-none-entry-with-non-urgent-note" as const,
      "entry-dept-is-null-vs-isNot-eu" as const,
      "json-path-equals-null-and-nested" as const,
      "json-string-and-array-filters" as const,
      "combined-and-or-not-relational-and-json" as const
    ),
  })
);

function sortEntriesPure(
  direction: "asc" | "desc",
  nulls: "first" | "last"
): FixedEntry[] {
  return [...FIXED_ENTRIES].sort((a, b) => {
    if (a.qty !== b.qty) {
      if (a.qty === null) return nulls === "first" ? -1 : 1;
      if (b.qty === null) return nulls === "first" ? 1 : -1;
      return direction === "asc" ? a.qty - b.qty : b.qty - a.qty;
    }
    return a.id.localeCompare(b.id);
  });
}

function expectedAdvancedQuery(spec: AdvancedQuerySpec): unknown {
  if (spec.kind === "cursorWalk") {
    const full = sortEntriesPure(spec.direction, spec.nulls).map((e) => e.id);
    if (!spec.backward) {
      // Forward page-by-page walk starting from first row:
      // page 0: take pageSize; subsequent pages: cursor = prevLast, skip = 1 + extraSkip, take = pageSize
      const pages: string[][] = [];
      let pos = 0;
      while (pos < full.length) {
        const page = full.slice(pos, pos + spec.pageSize);
        if (page.length === 0) break;
        pages.push(page);
        pos += page.length + spec.extraSkip;
      }
      return { full, pages, reconstructedEqualsFull: spec.extraSkip === 0 };
    }
    // Backward walk: start from last item with negative `take`, stepping backwards
    const pages: string[][] = [];
    let endExclusive = full.length;
    // First backward page: cursor = full[end-1], take = -pageSize (includes cursor)
    let first = true;
    while (endExclusive > 0) {
      const start = Math.max(0, endExclusive - spec.pageSize);
      const page = full.slice(start, endExclusive);
      if (page.length === 0) break;
      pages.push(page);
      if (start === 0) break;
      endExclusive = start - (first ? spec.extraSkip : spec.extraSkip);
      first = false;
    }
    return { full, pages, reconstructedEqualsFull: spec.extraSkip === 0 };
  }

  if (spec.kind === "distinctWindow") {
    // Sort by qty (with NULLS LAST for asc, NULLS FIRST for desc? Let's pin
    // explicit `nulls: "last"` on qty so PG and SQLite sort identically!)
    const sorted = sortEntriesPure(spec.qtyDir, "last");
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const row of sorted) {
      const k =
        spec.by === "category"
          ? (row.category ?? "\0NULL")
          : spec.by === "active"
            ? String(row.active)
            : `${row.category ?? "\0NULL"}\u0001${row.active}`;
      if (!seen.has(k)) {
        seen.add(k);
        deduped.push(row.id);
      }
    }
    const windowed =
      spec.take === null
        ? deduped.slice(spec.skip)
        : deduped.slice(spec.skip, spec.skip + spec.take);
    return { ids: windowed };
  }

  // deepRelationalAndJson
  const notesOf = (entryId: string) =>
    FIXED_NOTES.filter((n) => n.entryId === entryId);
  const entriesOf = (deptId: string) =>
    FIXED_ENTRIES.filter((e) => e.deptId === deptId);

  switch (spec.probe) {
    case "dept-some-entry-some-urgent-note":
      return {
        deptIds: FIXED_DEPTS.filter((d) =>
          entriesOf(d.id).some((e) => notesOf(e.id).some((n) => n.urgent))
        )
          .map((d) => d.id)
          .sort(),
      };
    case "dept-every-entry-every-urgent-note":
      // Vacuous truth: empty depts (d3) and entries with no notes (e4, e5, e7) satisfy `every`!
      // Only d1 has e1 which has non-urgent note n2 -> excluded!
      return {
        deptIds: FIXED_DEPTS.filter((d) =>
          entriesOf(d.id).every((e) => notesOf(e.id).every((n) => n.urgent))
        )
          .map((d) => d.id)
          .sort(),
      };
    case "dept-none-entry-with-non-urgent-note":
      return {
        deptIds: FIXED_DEPTS.filter(
          (d) =>
            !entriesOf(d.id).some((e) => notesOf(e.id).some((n) => !n.urgent))
        )
          .map((d) => d.id)
          .sort(),
      };
    case "entry-dept-is-null-vs-isNot-eu": {
      const deptById = new Map(FIXED_DEPTS.map((d) => [d.id, d]));
      const nullDeptIds = FIXED_ENTRIES.filter((e) => e.deptId === null)
        .map((e) => e.id)
        .sort();
      // `dept: { isNot: { region: "eu" } }` matches entries whose dept is NULL OR whose dept.region !== "eu" (including region === null)!
      const notEuDeptIds = FIXED_ENTRIES.filter((e) => {
        if (e.deptId === null) return true;
        const d = deptById.get(e.deptId)!;
        return d.region !== "eu";
      })
        .map((e) => e.id)
        .sort();
      return { nullDeptIds, notEuDeptIds };
    }
    case "json-path-equals-null-and-nested":
      return {
        themeDark: ["e1"],
        petNameFido: ["e1"],
        firstToyBall: ["e1"],
        nullableIsJsonNull: ["e2"],
        missingKeyMatchesNone: [],
        dbNullMatchesNull: ["e6"],
      };
    case "json-string-and-array-filters":
      return {
        themeContainsDark: ["e1", "e3"],
        literalContainsPercentUnderscore: ["e1"],
        accentStartsWithEclair: ["e1"],
        tagsContainsBeta: ["e1", "e3"],
        tagsContainsAdmin: ["e1"],
      };
    case "combined-and-or-not-relational-and-json":
      return {
        combinedIds: ["e1", "e3", "e7"],
      };
    default: {
      const exhaustive: never = spec.probe;
      return exhaustive;
    }
  }
}

async function runAdvancedQueryOnClient(
  client: AdvClient,
  spec: AdvancedQuerySpec
): Promise<unknown> {
  if (spec.kind === "cursorWalk") {
    const orderBy = [
      { qty: { sort: spec.direction, nulls: spec.nulls } },
      { id: "asc" as const },
    ];
    const fullRows = await client.entry.findMany({
      orderBy,
      select: { id: true },
    });
    const full = fullRows.map((r) => r.id);

    if (!spec.backward) {
      const pages: string[][] = [];
      let cursorId: string | undefined;
      for (let guard = 0; guard < full.length + 2; guard++) {
        const rows = await client.entry.findMany({
          orderBy,
          take: spec.pageSize,
          ...(cursorId !== undefined
            ? { cursor: { id: cursorId }, skip: 1 + spec.extraSkip }
            : {}),
          select: { id: true },
        });
        if (rows.length === 0) break;
        const ids = rows.map((r) => r.id);
        pages.push(ids);
        cursorId = ids.at(-1);
        if (rows.length < spec.pageSize) break;
      }
      const flat = pages.flat();
      return {
        full,
        pages,
        reconstructedEqualsFull: JSON.stringify(flat) === JSON.stringify(full),
      };
    }

    // Backward walk with negative `take`
    const pages: string[][] = [];
    let cursorId: string | undefined = full.at(-1);
    let isFirstPage = true;
    for (
      let guard = 0;
      guard < full.length + 2 && cursorId !== undefined;
      guard++
    ) {
      const rows = await client.entry.findMany({
        orderBy,
        cursor: { id: cursorId },
        skip: isFirstPage ? 0 : 1 + spec.extraSkip,
        take: -spec.pageSize,
        select: { id: true },
      });
      if (rows.length === 0) break;
      const ids = rows.map((r) => r.id);
      pages.push(ids);
      cursorId = ids[0];
      isFirstPage = false;
      if (rows.length < spec.pageSize) break;
    }
    const flatReversed = [...pages].reverse().flat();
    return {
      full,
      pages,
      reconstructedEqualsFull:
        JSON.stringify(flatReversed) === JSON.stringify(full),
    };
  }

  if (spec.kind === "distinctWindow") {
    const distinct: ("category" | "active")[] =
      spec.by === "category"
        ? ["category"]
        : spec.by === "active"
          ? ["active"]
          : ["category", "active"];
    const rows = await client.entry.findMany({
      distinct,
      orderBy: [{ qty: { sort: spec.qtyDir, nulls: "last" } }, { id: "asc" }],
      ...(spec.skip > 0 ? { skip: spec.skip } : {}),
      ...(spec.take !== null ? { take: spec.take } : {}),
      select: { id: true },
    });
    return { ids: rows.map((r) => r.id) };
  }

  // deepRelationalAndJson
  switch (spec.probe) {
    case "dept-some-entry-some-urgent-note": {
      const rows = await client.dept.findMany({
        where: { entries: { some: { notes: { some: { urgent: true } } } } },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      return { deptIds: rows.map((r) => r.id) };
    }
    case "dept-every-entry-every-urgent-note": {
      const rows = await client.dept.findMany({
        where: { entries: { every: { notes: { every: { urgent: true } } } } },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      return { deptIds: rows.map((r) => r.id) };
    }
    case "dept-none-entry-with-non-urgent-note": {
      const rows = await client.dept.findMany({
        where: { entries: { none: { notes: { some: { urgent: false } } } } },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      return { deptIds: rows.map((r) => r.id) };
    }
    case "entry-dept-is-null-vs-isNot-eu": {
      const nullRows = await client.entry.findMany({
        where: { dept: { is: null } },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      const notEuRows = await client.entry.findMany({
        where: { dept: { isNot: { region: "eu" } } },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      return {
        nullDeptIds: nullRows.map((r) => r.id),
        notEuDeptIds: notEuRows.map((r) => r.id),
      };
    }
    case "json-path-equals-null-and-nested": {
      const findIds = async (meta: Record<string, unknown>) =>
        (
          await client.entry.findMany({
            where: { meta: meta as never },
            orderBy: { id: "asc" },
            select: { id: true },
          })
        ).map((r) => r.id);
      return {
        themeDark: await findIds({ path: ["theme"], equals: "dark" }),
        petNameFido: await findIds({ path: ["pet", "name"], equals: "Fido" }),
        firstToyBall: await findIds({
          path: ["pet", "toys", "0"],
          equals: "ball",
        }),
        nullableIsJsonNull: await findIds({
          path: ["nullable"],
          equals: null,
        }),
        missingKeyMatchesNone: await findIds({
          path: ["doesNotExist"],
          equals: null,
        }),
        dbNullMatchesNull: await findIds({ equals: DbNull }),
      };
    }
    case "json-string-and-array-filters": {
      const findIds = async (meta: Record<string, unknown>) =>
        (
          await client.entry.findMany({
            where: { meta: meta as never },
            orderBy: { id: "asc" },
            select: { id: true },
          })
        ).map((r) => r.id);
      return {
        themeContainsDark: await findIds({
          path: ["theme"],
          string_contains: "dark",
        }),
        literalContainsPercentUnderscore: await findIds({
          path: ["literal"],
          string_contains: "100%_\\",
        }),
        accentStartsWithEclair: await findIds({
          path: ["accent"],
          string_starts_with: "Écl",
        }),
        tagsContainsBeta: await findIds({
          path: ["tags"],
          array_contains: "beta",
        }),
        tagsContainsAdmin: await findIds({
          path: ["tags"],
          array_contains: "admin",
        }),
      };
    }
    case "combined-and-or-not-relational-and-json": {
      const rows = await client.entry.findMany({
        where: {
          OR: [
            {
              AND: [
                { dept: { is: { region: "eu" } } },
                { NOT: { qty: { lt: 10 } } },
              ],
            },
            { meta: { path: ["tags"], array_contains: "ops" } as never },
          ],
        },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      return { combinedIds: rows.map((r) => r.id) };
    }
    default: {
      const exhaustive: never = spec.probe;
      return exhaustive;
    }
  }
}

oracleProperty<AdvancedQuerySpec, unknown>({
  id: "viborm.query.cursor-distinct-and-deep-filters",
  law: {
    statement:
      "Forward and backward cursor pagination (with nullable sort keys and nulls first/last), `distinct` windows (including `skip` without `take`), 3-level relational quantifiers (`some`/`every`/`none`/`is`/`isNot`), and JSON path/string/array filters return identical results on PGlite, SQLite3, and the pure JS reference model.",
    authority:
      "src/query-engine/raptor3/shared/query.ts & src/query-engine/raptor3/shared/terms.ts — cross-dialect cursor, distinct, relational, and JSON filter parity",
    limits:
      "Sampled mutation testing (`--sample 15`) applies to the large Raptor 3 `query.ts`/`terms.ts` modules to stay within credential-free budget.",
  },
  owns: [
    "src/query-engine/raptor3/shared/sql-queries.ts",
    "src/query-engine/raptor3/shared/query.ts",
    "src/query-engine/raptor3/shared/decimal.ts",
    "src/query-engine/raptor3/shared/terms.ts",
    "src/query-engine/raptor3/commands/index.ts",
  ],
  histories: {
    fixed: [
      {
        name: "cursor-forward-desc-nulls-first-page-2",
        history: {
          kind: "cursorWalk",
          direction: "desc",
          nulls: "first",
          pageSize: 2,
          backward: false,
          extraSkip: 0,
        },
      },
      {
        name: "cursor-backward-asc-nulls-last-page-2",
        history: {
          kind: "cursorWalk",
          direction: "asc",
          nulls: "last",
          pageSize: 2,
          backward: true,
          extraSkip: 0,
        },
      },
      {
        name: "distinct-multi-column-skip-without-take",
        history: {
          kind: "distinctWindow",
          by: "category_active",
          qtyDir: "desc",
          skip: 2,
          take: null,
        },
      },
      {
        name: "deep-3level-every-vacuous-truth",
        history: {
          kind: "deepRelationalAndJson",
          probe: "dept-every-entry-every-urgent-note",
        },
      },
      {
        name: "deep-isNot-with-null-fk-and-null-region",
        history: {
          kind: "deepRelationalAndJson",
          probe: "entry-dept-is-null-vs-isNot-eu",
        },
      },
      {
        name: "json-path-dbnull-vs-json-null-and-metachars",
        history: {
          kind: "deepRelationalAndJson",
          probe: "json-string-and-array-filters",
        },
      },
      {
        name: "combined-3valued-not-relational-and-json",
        history: {
          kind: "deepRelationalAndJson",
          probe: "combined-and-or-not-relational-and-json",
        },
      },
    ],
    arbitrary: advancedQueryArb,
    fixedSeeds: [20_261_208],
    runs: 28,
    states: [
      "forwardCursorWalk",
      "backwardCursorWalk",
      "distinctSkipWithoutTake",
      "deepRelationalQuantifier",
      "jsonPathAndArrayFilter",
    ],
    constructed: [
      {
        name: "forward-cursor-walk",
        enters: ["forwardCursorWalk"],
        bases: 2,
        build: (base) => ({
          kind: "cursorWalk",
          direction: base.kind === "cursorWalk" ? base.direction : "desc",
          nulls: base.kind === "cursorWalk" ? base.nulls : "first",
          pageSize: 2,
          backward: false,
          extraSkip: 0,
        }),
      },
      {
        name: "backward-cursor-walk",
        enters: ["backwardCursorWalk"],
        bases: 2,
        build: (base) => ({
          kind: "cursorWalk",
          direction: base.kind === "cursorWalk" ? base.direction : "asc",
          nulls: base.kind === "cursorWalk" ? base.nulls : "last",
          pageSize: 2,
          backward: true,
          extraSkip: 0,
        }),
      },
      {
        name: "distinct-skip-without-take",
        enters: ["distinctSkipWithoutTake"],
        bases: 2,
        build: (base) => ({
          kind: "distinctWindow",
          by: base.kind === "distinctWindow" ? base.by : "category_active",
          qtyDir: base.kind === "distinctWindow" ? base.qtyDir : "desc",
          skip: 2,
          take: null,
        }),
      },
      {
        name: "deep-relational-quantifier",
        enters: ["deepRelationalQuantifier"],
        bases: 2,
        build: () => ({
          kind: "deepRelationalAndJson",
          probe: "dept-every-entry-every-urgent-note",
        }),
      },
      {
        name: "json-path-and-array-filter",
        enters: ["jsonPathAndArrayFilter"],
        bases: 2,
        build: () => ({
          kind: "deepRelationalAndJson",
          probe: "json-string-and-array-filters",
        }),
      },
    ],
  },
  reached: (spec, trace) => {
    const pg = trace.find((o) => o.checkpoint === "pglite")?.value;
    if (pg === undefined) return [];
    if (spec.kind === "cursorWalk") {
      return [spec.backward ? "backwardCursorWalk" : "forwardCursorWalk"];
    }
    if (
      spec.kind === "distinctWindow" &&
      spec.skip > 0 &&
      spec.take === null
    ) {
      return ["distinctSkipWithoutTake"];
    }
    if (spec.kind === "deepRelationalAndJson") {
      if (
        spec.probe === "json-string-and-array-filters" ||
        spec.probe === "combined-and-or-not-relational-and-json"
      ) {
        return ["jsonPathAndArrayFilter"];
      }
      return ["deepRelationalQuantifier"];
    }
    return [];
  },
  model: expectedAdvancedQuery,
  driver: async (spec, observe) => {
    try {
      const { pgClient, sqClient } = await ensureRichEnv();
      const pgRes = await runAdvancedQueryOnClient(pgClient, spec);
      const sqRes = await runAdvancedQueryOnClient(sqClient, spec);
      observe("pglite", pgRes);
      observe("sqlite3", sqRes);
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_spec, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `advanced query oracle failed: ${String(err)}`,
        "advanced query matches pure model"
      );
    }
    for (const dialect of ["pglite", "sqlite3"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} matches pure advanced query model`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects missing row during backward cursor pagination walk",
      law: "pglite matches pure advanced query model",
      history: { fixed: "cursor-backward-asc-nulls-last-page-2" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  reconstructedEqualsFull: false,
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 3. Per-Parent Nested Pagination (`take` / `skip` / `cursor` / `distinct` with Ties)
// =============================================================================

interface NestedTieEntry {
  readonly id: string;
  readonly deptId: string;
  readonly category: string | null;
  readonly active: boolean;
  readonly qty: number | null;
}

const NESTED_TIE_DEPTS: readonly FixedDept[] = [
  { id: "np1", name: "Parent-A", region: "eu" },
  { id: "np2", name: "Parent-B", region: "us" },
  { id: "np3", name: "Parent-Empty", region: null },
  { id: "np4", name: "Parent-Single", region: "eu" },
];

// Rich in per-parent ties on `qty` (10, 10, 10, null, null) and `category`
const NESTED_TIE_ENTRIES: readonly NestedTieEntry[] = [
  { id: "ne1", deptId: "np1", category: "catA", active: true, qty: 10 },
  { id: "ne2", deptId: "np1", category: "catA", active: false, qty: 10 },
  { id: "ne3", deptId: "np1", category: "catB", active: true, qty: 10 },
  { id: "ne4", deptId: "np1", category: "catB", active: true, qty: 20 },
  { id: "ne5", deptId: "np1", category: null, active: false, qty: null },
  { id: "ne6", deptId: "np1", category: "catC", active: false, qty: null },
  { id: "ne7", deptId: "np2", category: "catA", active: true, qty: 10 },
  { id: "ne8", deptId: "np2", category: "catA", active: true, qty: 10 },
  { id: "ne9", deptId: "np2", category: "catB", active: false, qty: 5 },
  { id: "ne10", deptId: "np2", category: null, active: true, qty: 30 },
  { id: "ne11", deptId: "np4", category: "catA", active: true, qty: 10 },
];

let nestedEnvPromise: Promise<PairEnv> | undefined;
async function ensureNestedPageEnv(): Promise<PairEnv> {
  if (nestedEnvPromise === undefined) {
    nestedEnvPromise = (async () => {
      const pg = getPglite();
      nsSeq += 1;
      const ns = `qadv_nested_${nsSeq}`;
      await pg.exec(`CREATE SCHEMA "${ns}";`);
      const pgClient = createClient({
        schema: advSchema,
        driver: new PGliteDriver({ client: pg, namespace: ns }),
      });
      const sqClient = createClient({
        schema: advSchema,
        driver: new SQLite3Driver(),
      });
      for (const client of [pgClient, sqClient]) {
        await push(client);
        await client.dept.createMany({ data: [...NESTED_TIE_DEPTS] });
        await client.entry.createMany({
          data: NESTED_TIE_ENTRIES.map((e) => ({
            id: e.id,
            deptId: e.deptId,
            category: e.category,
            active: e.active,
            qty: e.qty,
            score: null,
            amount: null,
            label: null,
            createdAt: null,
            meta: DbNull,
          })),
        });
      }
      return { pgClient, sqClient };
    })();
  }
  return nestedEnvPromise;
}

interface NestedPageSpec {
  readonly qtyDir: "asc" | "desc";
  readonly nulls: "first" | "last";
  readonly idDir: "asc" | "desc";
  readonly take: number | null;
  readonly skip: 0 | 1 | 2;
  readonly cursorId: string | null;
  readonly distinct: null | "category" | "qty" | "category_active";
}

const nestedPageSpecArb: fc.Arbitrary<NestedPageSpec> = fc.record({
  qtyDir: fc.constantFrom<"asc" | "desc">("asc", "desc"),
  nulls: fc.constantFrom<"first" | "last">("first", "last"),
  idDir: fc.constantFrom<"asc" | "desc">("asc", "desc"),
  take: fc.constantFrom<number | null>(null, 1, 2, 3, -1, -2),
  skip: fc.constantFrom<0 | 1 | 2>(0, 1, 2),
  cursorId: fc.constantFrom<string | null>(
    null,
    "ne1",
    "ne2",
    "ne3",
    "ne5",
    "ne7",
    "ne8",
    "ne11"
  ),
  distinct: fc.constantFrom<null | "category" | "qty" | "category_active">(
    null,
    "category",
    "qty",
    "category_active"
  ),
});

interface NestedPageResult {
  readonly parents: ReadonlyArray<{
    readonly id: string;
    readonly entryIds: readonly string[];
  }>;
}

function cmpNullableNum(
  a: number | null,
  b: number | null,
  dir: "asc" | "desc",
  nulls: "first" | "last"
): number {
  if (a === null && b === null) return 0;
  if (a === null) return nulls === "first" ? -1 : 1;
  if (b === null) return nulls === "first" ? 1 : -1;
  return dir === "asc" ? a - b : b - a;
}

function cmpId(a: string, b: string, dir: "asc" | "desc"): number {
  if (a === b) return 0;
  return dir === "asc" ? (a < b ? -1 : 1) : a < b ? 1 : -1;
}

function expectedNestedPage(spec: NestedPageSpec): NestedPageResult {
  const cmpRow = (a: NestedTieEntry, b: NestedTieEntry): number =>
    cmpNullableNum(a.qty, b.qty, spec.qtyDir, spec.nulls) ||
    cmpId(a.id, b.id, spec.idDir);

  const anchor =
    spec.cursorId === null
      ? undefined
      : NESTED_TIE_ENTRIES.find((e) => e.id === spec.cursorId);

  const parents = [...NESTED_TIE_DEPTS]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((dept) => {
      let rows = NESTED_TIE_ENTRIES.filter((e) => e.deptId === dept.id);
      rows.sort(cmpRow);

      const negative = spec.take !== null && spec.take < 0;
      const absTake = spec.take === null ? undefined : Math.abs(spec.take);

      // 1. Keyset cursor filter against the cursor anchor's sort tuple
      if (spec.cursorId !== null) {
        if (!anchor) return { id: dept.id, entryIds: [] };
        rows = negative
          ? rows.filter((r) => cmpRow(r, anchor) <= 0)
          : rows.filter((r) => cmpRow(r, anchor) >= 0);
      }

      // 2. Per-parent distinct (preserves first row per distinct key in declared orderBy order)
      if (spec.distinct !== null) {
        const seen = new Set<string>();
        const deduped: NestedTieEntry[] = [];
        for (const r of rows) {
          const key =
            spec.distinct === "category"
              ? JSON.stringify([r.category])
              : spec.distinct === "qty"
                ? JSON.stringify([r.qty])
                : JSON.stringify([r.category, r.active]);
          if (!seen.has(key)) {
            seen.add(key);
            deduped.push(r);
          }
        }
        rows = deduped;
      }

      // 3. Per-parent skip + take (positive from start, negative from end)
      if (negative) {
        const endExclusive = rows.length - spec.skip;
        if (endExclusive <= 0) {
          return { id: dept.id, entryIds: [] };
        }
        const start =
          absTake === undefined ? 0 : Math.max(0, endExclusive - absTake);
        rows = rows.slice(start, endExclusive);
      } else {
        const start = spec.skip;
        rows =
          absTake === undefined
            ? rows.slice(start)
            : rows.slice(start, start + absTake);
      }

      return { id: dept.id, entryIds: rows.map((r) => r.id) };
    });

  return { parents };
}

async function runNestedPageOnClient(
  client: AdvClient,
  spec: NestedPageSpec
): Promise<NestedPageResult> {
  const distinct =
    spec.distinct === "category"
      ? (["category"] as const)
      : spec.distinct === "qty"
        ? (["qty"] as const)
        : spec.distinct === "category_active"
          ? (["category", "active"] as const)
          : undefined;

  const rows = await client.dept.findMany({
    orderBy: { id: "asc" },
    select: {
      id: true,
      entries: {
        orderBy: [
          { qty: { sort: spec.qtyDir, nulls: spec.nulls } },
          { id: spec.idDir },
        ],
        ...(distinct !== undefined ? { distinct: [...distinct] } : {}),
        ...(spec.cursorId !== null ? { cursor: { id: spec.cursorId } } : {}),
        ...(spec.skip > 0 ? { skip: spec.skip } : {}),
        ...(spec.take !== null ? { take: spec.take } : {}),
        select: { id: true },
      },
    },
  });

  return {
    parents: rows.map((p) => ({
      id: p.id,
      entryIds: p.entries.map((e) => e.id),
    })),
  };
}

oracleProperty<NestedPageSpec, NestedPageResult>({
  id: "viborm.query.nested-per-parent-pagination",
  law: {
    statement:
      "Per-parent nested `take` (positive and negative), `skip`, `cursor`, and `distinct` over tied nullable sort keys produce identical per-parent child slices on PGlite, SQLite3, and the pure JS reference model.",
    authority:
      "src/query-engine/raptor3/shared/sql-queries.ts & src/query-engine/raptor3/shared/query.ts — per-parent relation windowing",
    limits:
      "Uses `dept -> entries` fixture with tied `qty`, `category`, and NULL sort keys.",
  },
  owns: [
    "src/query-engine/raptor3/shared/sql-queries.ts",
    "src/query-engine/raptor3/shared/query.ts",
    "src/query-engine/raptor3/shared/decimal.ts",
    "src/query-engine/raptor3/shared/terms.ts",
    "src/query-engine/raptor3/commands/index.ts",
  ],
  histories: {
    fixed: [
      {
        name: "nested-take-skip-with-qty-ties",
        history: {
          qtyDir: "asc",
          nulls: "last",
          idDir: "asc",
          take: 2,
          skip: 1,
          cursorId: null,
          distinct: null,
        },
      },
      {
        name: "nested-cursor-negative-take-with-ties",
        history: {
          qtyDir: "desc",
          nulls: "first",
          idDir: "asc",
          take: -2,
          skip: 1,
          cursorId: "ne3",
          distinct: null,
        },
      },
      {
        name: "nested-distinct-category-with-skip-take",
        history: {
          qtyDir: "asc",
          nulls: "first",
          idDir: "desc",
          take: 2,
          skip: 1,
          cursorId: null,
          distinct: "category",
        },
      },
    ],
    arbitrary: nestedPageSpecArb,
    fixedSeeds: [20_261_211],
    runs: 30,
    states: [
      "positiveTakeWithSkip",
      "negativeTakeWithCursor",
      "distinctPerParent",
      "nullsFirstDesc",
    ],
    constructed: [
      {
        name: "negative-take-cursor-nulls-first",
        enters: ["negativeTakeWithCursor", "nullsFirstDesc"],
        bases: 2,
        build: (base) => ({
          ...base,
          qtyDir: "desc",
          nulls: "first",
          take: -2,
          skip: 1,
          cursorId: "ne3",
          distinct: null,
        }),
      },
      {
        name: "positive-take-skip-distinct",
        enters: ["positiveTakeWithSkip", "distinctPerParent"],
        bases: 2,
        build: (base) => ({
          ...base,
          take: 2,
          skip: 1,
          cursorId: null,
          distinct: "category",
        }),
      },
    ],
  },
  reached: (spec, trace) => {
    const pg = trace.find((o) => o.checkpoint === "pglite")?.value as
      | NestedPageResult
      | undefined;
    if (!pg || pg.parents.length === 0) return [];
    const out: string[] = [];
    if (spec.take !== null && spec.take > 0 && spec.skip > 0) {
      out.push("positiveTakeWithSkip");
    }
    if (spec.take !== null && spec.take < 0 && spec.cursorId !== null) {
      out.push("negativeTakeWithCursor");
    }
    if (spec.distinct !== null) {
      out.push("distinctPerParent");
    }
    if (spec.qtyDir === "desc" && spec.nulls === "first") {
      out.push("nullsFirstDesc");
    }
    return out;
  },
  model: expectedNestedPage,
  driver: async (spec, observe) => {
    try {
      const { pgClient, sqClient } = await ensureNestedPageEnv();
      const pgRes = await runNestedPageOnClient(pgClient, spec);
      const sqRes = await runNestedPageOnClient(sqClient, spec);
      observe("pglite", pgRes);
      observe("sqlite3", sqRes);
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_spec, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `nested per-parent pagination oracle failed: ${String(err)}`,
        "nested per-parent pagination matches pure model"
      );
    }
    for (const dialect of ["pglite", "sqlite3"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} matches pure per-parent nested pagination model`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects global take leaking across parents instead of per-parent slicing",
      law: "pglite matches pure per-parent nested pagination model",
      history: { fixed: "nested-take-skip-with-qty-ties" },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "pglite") return o;
          const res = o.value as NestedPageResult;
          return {
            ...o,
            value: {
              parents: res.parents.map((p, idx) =>
                idx === 1 ? { ...p, entryIds: [] } : p
              ),
            },
          };
        }),
    },
  ],
});
