import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import {
  createClient,
  type VibORMClient,
  type VibORMConfig,
} from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import { pushV1 as push } from "@migrations/push-v1";
import {
  callerText,
  memberRead,
  relations,
} from "@query-engine/raptor3/shared/query";
import { DbNull, s } from "@schema";
import { sql } from "@sql";
import {
  differs,
  type Observation,
  oracleProperty,
  pass,
  violation,
} from "@tanstack/oracles";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import {
  createModelRegistry,
  TestQueryEngine,
} from "@tests/fixtures/query-engine";
import { createSchemaRegistry } from "@validation";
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

// One department source, one entry source and three reads of its matching
// key set cost five FROM items. Joining the set saves one relation.
const relationPlans = {
  qualified: 1,
  "self-join": 2,
  shared: 3,
  "exact-fit": "three reads",
  "one-over": "joined",
};
oracleProperty<keyof typeof relationPlans, string | number>({
  id: "viborm.query.relation-budget",
  law: {
    statement:
      "Each FROM item consumes one relation, including a shared member's own source and each use. A shared key set stays in place at the limit and is joined when one relation over. Column references and caller-supplied SQL consume none of the engine's budget.",
    authority:
      "src/query-engine/raptor3/AGENTS.md — relationsPerStatement and Neki",
    limits:
      "Quoted aliases and one shared member. A compiled PGlite read crosses a synthetic four/five relation threshold. No hosted provider or runtime speed claim.",
  },
  owns: [
    "src/query-engine/raptor3/shared/query.ts",
    "src/query-engine/raptor3/shared/sql-queries.ts",
  ],
  histories: {
    enumerated: ["exact-fit", "one-over", "qualified", "self-join", "shared"],
    states: ["exact-fit", "one-over", "qualified", "self-join", "shared"],
  },
  label: (shape) => shape,
  model: (shape) => relationPlans[shape],
  driver: (shape, observe) => {
    if (shape === "exact-fit" || shape === "one-over") {
      const engine = new TestQueryEngine(
        new PGliteDriver({
          client: getPglite(),
          relationsPerStatement: shape === "exact-fit" ? 5 : 4,
        }),
        createModelRegistry(advSchema, createSchemaRegistry(advSchema))
      );
      const statement = engine
        .build(dept, "findMany", {
          where: {
            OR: ["A", "B", "C"].map((name) => ({
              name,
              entries: { some: { active: true } },
            })),
          },
          select: { id: true },
        })
        .toStatement();
      observe(
        "plan",
        statement.includes('CROSS JOIN "__shared_')
          ? "joined"
          : statement.split('FROM "__shared_').length === 4
            ? "three reads"
            : "other"
      );
      return;
    }
    const adapter = new PostgresAdapter();
    const statement =
      shape === "qualified"
        ? sql`SELECT "q19"."id", "q19"."name" FROM employee "q19" WHERE "q19"."name" = ${callerText(sql`'"q777"'`)}`
        : shape === "self-join"
          ? sql`SELECT \`q0\`.id FROM employee \`q0\` JOIN employee \`q12\` ON \`q0\`.manager = \`q12\`.id`
          : sql`WITH staff AS (SELECT "q0".id FROM employee "q0") SELECT * FROM ${memberRead(adapter, "staff")} UNION ALL SELECT * FROM ${memberRead(adapter, "staff")}`;
    observe("cost", relations(statement));
  },
  check: (_, trace, expected) =>
    differs(
      typeof expected === "number" ? "cost" : "plan",
      "FROM item budget",
      trace[0]?.value,
      expected
    ) ?? pass,
  reached: (shape, trace, expected) =>
    trace[0]?.value === expected ? [shape] : [],
  calibrations: [
    {
      name: "joins prematurely at the exact limit",
      law: "FROM item budget",
      history: { enumerated: "exact-fit" },
      corrupt: (trace) => trace.map((o) => ({ ...o, value: "joined" })),
    },
    {
      name: "charges the extra qualified references",
      law: "FROM item budget",
      history: { enumerated: "qualified" },
      corrupt: (trace) => trace.map((o) => ({ ...o, value: 4 })),
    },
  ],
});

const uuidMin = "usr-00234567-89ab-4def-8123-456789abcdef";
const uuidMax = "usr-f1234567-89ab-4def-8123-456789abcdef";
const uuidColumn = '(?:"[^"]+"\\.)?"ref"';
const uuidOperands = new RegExp(
  `\\b(MIN|MAX)\\(\\s*(?:CAST\\(\\s*${uuidColumn}\\s+AS\\s+TEXT\\s*\\)|${uuidColumn}(?:::[a-z0-9_]+)?|CASE\\s+WHEN\\s+${uuidColumn}\\s+IS\\s+NULL\\s+THEN\\s+NULL\\s+ELSE\\s+LOWER\\(\\s*HEX\\(\\s*${uuidColumn}\\s*\\)\\s*\\)\\s+END)\\s*\\)`,
  "gi"
);
const uuidSchema = {
  sample: s.model({ id: s.int().id(), ref: s.string().uuid("usr").nullable() }),
};

function extremaDifference(
  trace: readonly Observation[],
  expected: readonly string[]
) {
  return (
    differs(
      "operands",
      "identifier aggregate reads only the column",
      trace.find((o) => o.checkpoint === "operands")?.value,
      ["MAX", "MIN"]
    ) ??
    differs(
      "extrema",
      "UUID text order",
      trace.find((o) => o.checkpoint === "extrema")?.value,
      expected
    )
  );
}

oracleProperty<"postgres" | "sqlite", readonly string[]>({
  id: "viborm.query.uuid-extrema",
  law: {
    statement:
      "MIN and MAX aggregate the identifier column with no external operands. They ignore nulls and preserve the canonical UUID prefix and byte order.",
    authority: "src/query-engine/raptor3/AGENTS.md — identifier storage",
    limits:
      "One nullable prefixed UUID, native on PostgreSQL and compact bytes on SQLite. Checks a prepared aggregate and executes it through the public client.",
  },
  owns: [
    "src/query-engine/raptor3/shared/identifier.ts",
    "src/query-engine/raptor3/shared/sql-queries.ts",
  ],
  histories: {
    enumerated: ["postgres", "sqlite"],
    states: ["postgres", "sqlite"],
  },
  label: (dialect) => dialect,
  model: () => [uuidMin, uuidMax],
  driver: async (dialect, observe) => {
    const makePostgres = async () => {
      const pg = getPglite();
      const namespace = `qadv_uuid_${++nsSeq}`;
      await pg.exec(`CREATE SCHEMA "${namespace}"`);
      return new PGliteDriver({ client: pg, namespace });
    };
    const driver =
      dialect === "postgres" ? await makePostgres() : new SQLite3Driver();
    const client = createClient({ schema: uuidSchema, driver });
    try {
      const registry = createModelRegistry(
        uuidSchema,
        createSchemaRegistry(uuidSchema)
      );
      const engine = new TestQueryEngine(driver, registry);
      const args = {
        _min: { ref: true },
        _max: { ref: true },
      } satisfies Parameters<typeof client.sample.aggregate>[0];
      const statement = engine.build(uuidSchema.sample, "aggregate", args);
      // Carrier keys may themselves be parameters. Check just the operand
      // of each aggregate before sending the prepared shape to a provider.
      const operands = Array.from(
        statement.toStatement().matchAll(uuidOperands),
        (match) => match[1]?.toUpperCase()
      ).sort();
      observe("operands", operands);
      if (operands.length !== 2) return;
      await push(client);
      await client.sample.createMany({
        data: [
          { id: 1, ref: uuidMax },
          { id: 2, ref: null },
          { id: 3, ref: uuidMin },
        ],
      });
      const result = await client.sample.aggregate(args);
      observe("extrema", [result._min.ref, result._max.ref]);
    } finally {
      if (dialect === "sqlite") await client.$disconnect();
    }
  },
  check: (_, trace, expected) => extremaDifference(trace, expected) ?? pass,
  reached: (shape, trace, expected) =>
    extremaDifference(trace, expected) ? [] : [shape],
  calibrations: [
    {
      name: "binds constants in place of both column operands",
      law: "identifier aggregate reads only the column",
      history: { enumerated: "postgres" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "operands" ? { ...o, value: [] } : o
        ),
    },
    {
      name: "mixes a bound parameter into an aggregate operand",
      law: "identifier aggregate reads only the column",
      history: { enumerated: "postgres" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "operands"
            ? {
                ...o,
                value: Array.from(
                  'SELECT MIN(COALESCE("t0"."ref", $1)), MAX("t0"."ref") FROM "sample"'.matchAll(
                    uuidOperands
                  ),
                  (match) => match[1]?.toUpperCase()
                ).sort(),
              }
            : o
        ),
    },
    {
      name: "loses the lower bound",
      law: "UUID text order",
      history: { enumerated: "sqlite" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "extrema" ? { ...o, value: [null, uuidMax] } : o
        ),
    },
  ],
});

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
      "On the generated PGlite and SQLite3 datasets, aggregate and groupBy results match the reference model for the selected filters, grouping, ordering and pagination, including null groups, exact Decimal(12,2) sums and numeric averages rounded to six decimal places.",
    authority:
      "docs/content/docs/client/(read)/aggregate.mdx — Functions; docs/content/docs/client/(read)/group-by.mdx — With filtering, Options; src/query-engine/AGENTS.md — Fixed-decimal semantics",
    limits:
      "Cross-provider equality is limited to the generated ranges and sort keys. IEEE-754 floating-point `_avg` is compared rounded to 6 decimal places; `_count`, `_sum`, `_min`, `_max`, and fixed-scale `Decimal(12,2)` are compared strictly.",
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
    bases: 2,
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
        build: (base) => ({
          ...base,
          filterMode: "emptyMatch",
        }),
      },
      {
        name: "paged-group-by-active",
        enters: ["pagedGroupBy"],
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
    if (!(pg?.agg && Array.isArray(pg.groups))) return [];
    const out: string[] = [];
    if (pg.groups.some((g) => "category" in g && g.category === null)) {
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
      "docs/content/docs/client/pagination.mdx — Cursor queries are deterministic, Bi-directional Cursor, distinct; docs/content/docs/client/filtering/relations-to-many.mdx — some, every, none; docs/content/docs/client/filtering/relations-to-one.mdx — is, isNot; docs/content/docs/client/filtering/json.mdx — Path Queries, String Operations, Array Operations",
    limits:
      "Provider parity covers the generated JSON paths and values. The public distinct examples leave the choice among tied representatives unspecified.",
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
    bases: 2,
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
        build: () => ({
          kind: "deepRelationalAndJson",
          probe: "dept-every-entry-every-urgent-note",
        }),
      },
      {
        name: "json-path-and-array-filter",
        enters: ["jsonPathAndArrayFilter"],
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
    if (spec.kind === "distinctWindow" && spec.skip > 0 && spec.take === null) {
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
      "docs/content/docs/client/pagination.mdx — Cursor queries are deterministic, Bi-directional Cursor; docs/architecture/prisma-parity-v2-plan.md — W3 — Read surface",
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
    bases: 2,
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

// =============================================================================
// 4. Rich Schema Differential: Composite PKs, `through`, Self/M2M & Polymorphic
// =============================================================================

const richOrg = s
  .model({
    id: s.string().id(),
    title: s.string(),
    parentOrgId: s.string().nullable(),
    parentOrg: s
      .toOne(() => richOrg)
      .name("richOrgTree")
      .fields("parentOrgId")
      .references("id")
      .onDelete("setNull"),
    subOrgs: s.toMany(() => richOrg).name("richOrgTree"),
    kids: s.toMany(() => richKid),
    tags: s.toMany(() => richTag),
    members: s
      .toMany(() => richPerson)
      .name("richOrgMembers")
      .through(() => richMembership)
      .source("org")
      .target("person"),
    notes: s.toMany(() => richNote).name("richNoteTarget"),
    attachments: s.toMany(() => richAttachment).name("richAttachTargets"),
  })
  .map("qadv_rich_orgs");

const richPerson = s
  .model({
    id: s.string().id(),
    name: s.string(),
    orgs: s.toMany(() => richOrg).name("richOrgMembers"),
    ledKids: s.toMany(() => richKid),
    notes: s.toMany(() => richNote).name("richNoteTarget"),
    attachments: s.toMany(() => richAttachment).name("richAttachTargets"),
  })
  .map("qadv_rich_persons");

const richMembership = s
  .model({
    orgId: s.string(),
    personId: s.string(),
    role: s.string().default("member"),
    org: s
      .toOne(() => richOrg)
      .fields("orgId")
      .references("id")
      .onDelete("cascade"),
    person: s
      .toOne(() => richPerson)
      .fields("personId")
      .references("id")
      .onDelete("cascade"),
  })
  .id(["orgId", "personId"])
  .map("qadv_rich_memberships");

const richKid = s
  .model({
    a: s.string(),
    b: s.string(),
    orgId: s.string(),
    leadId: s.string().nullable(),
    v: s.int(),
    org: s
      .toOne(() => richOrg)
      .fields("orgId")
      .references("id")
      .onDelete("cascade"),
    lead: s
      .toOne(() => richPerson)
      .fields("leadId")
      .references("id")
      .onDelete("setNull"),
  })
  .id(["a", "b"])
  .map("qadv_rich_kids");

const richTag = s
  .model({
    id: s.string().id(),
    label: s.string(),
    orgs: s.toMany(() => richOrg),
  })
  .map("qadv_rich_tags");

const richNote = s
  .model({
    id: s.string().id(),
    text: s.string(),
    target: s
      .toOne(
        { org: () => richOrg, person: () => richPerson },
        { values: { org: "qadv.org", person: "qadv.person" } }
      )
      .name("richNoteTarget")
      .optional(),
  })
  .map("qadv_rich_notes");

const richAttachment = s
  .model({
    id: s.string().id(),
    label: s.string(),
    targets: s
      .toMany(
        { org: () => richOrg, person: () => richPerson },
        { values: { org: "qadv.att.org", person: "qadv.att.person" } }
      )
      .name("richAttachTargets"),
  })
  .map("qadv_rich_attachments");

const richRelSchema = {
  richOrg,
  richPerson,
  richMembership,
  richKid,
  richTag,
  richNote,
  richAttachment,
};

type RichRelClient = VibORMClient<VibORMConfig<typeof richRelSchema>>;

interface RichOrgRow {
  readonly id: string;
  readonly title: string;
  readonly parentOrgId: string | null;
}
interface RichPersonRow {
  readonly id: string;
  readonly name: string;
}
interface RichMembershipRow {
  readonly orgId: string;
  readonly personId: string;
  readonly role: string;
}
interface RichKidRow {
  readonly a: string;
  readonly b: string;
  readonly orgId: string;
  readonly leadId: string | null;
  readonly v: number;
}
interface RichTagRow {
  readonly id: string;
  readonly label: string;
  readonly orgIds: readonly string[];
}
interface RichNoteRow {
  readonly id: string;
  readonly text: string;
  readonly target:
    | { readonly type: "org"; readonly id: string }
    | { readonly type: "person"; readonly id: string }
    | null;
}
interface RichAttachmentRow {
  readonly id: string;
  readonly label: string;
  readonly orgIds: readonly string[];
  readonly personIds: readonly string[];
}

const RICH_ORGS: readonly RichOrgRow[] = [
  { id: "o1", title: "Alpha", parentOrgId: null },
  { id: "o2", title: "Beta", parentOrgId: "o1" },
  { id: "o3", title: "Gamma", parentOrgId: "o2" },
  { id: "o4", title: "Solo", parentOrgId: null },
];

const RICH_PERSONS: readonly RichPersonRow[] = [
  { id: "u1", name: "Ada" },
  { id: "u2", name: "Lin" },
  { id: "u3", name: "Zoe" },
];

const RICH_MEMBERSHIPS: readonly RichMembershipRow[] = [
  { orgId: "o1", personId: "u1", role: "admin" },
  { orgId: "o1", personId: "u2", role: "member" },
  { orgId: "o2", personId: "u2", role: "admin" },
  { orgId: "o3", personId: "u1", role: "member" },
  // o4 has 0 members (tests vacuous `every` / `none`), u3 has 0 orgs
];

const RICH_KIDS: readonly RichKidRow[] = [
  { a: "", b: "null", orgId: "o1", leadId: "u1", v: 10 },
  { a: "a:b", b: "x|y", orgId: "o1", leadId: null, v: 20 },
  { a: "a:b", b: "z", orgId: "o2", leadId: "u2", v: 30 },
  { a: "null", b: "", orgId: "o2", leadId: "u1", v: 40 },
  { a: "x|y", b: "a:b", orgId: "o3", leadId: null, v: 50 },
];

const RICH_TAGS: readonly RichTagRow[] = [
  { id: "t1", label: "core", orgIds: ["o1", "o2"] },
  { id: "t2", label: "edge", orgIds: ["o1"] },
  { id: "t3", label: "idle", orgIds: [] },
];

const RICH_NOTES: readonly RichNoteRow[] = [
  { id: "rn1", text: "on-alpha", target: { type: "org", id: "o1" } },
  { id: "rn2", text: "on-beta", target: { type: "org", id: "o2" } },
  { id: "rn3", text: "on-ada", target: { type: "person", id: "u1" } },
  { id: "rn4", text: "on-zoe", target: { type: "person", id: "u3" } },
  { id: "rn5", text: "unlinked", target: null },
];

const RICH_ATTACHMENTS: readonly RichAttachmentRow[] = [
  { id: "att1", label: "mixed", orgIds: ["o1", "o2"], personIds: ["u1"] },
  { id: "att2", label: "orgs-only", orgIds: ["o1"], personIds: [] },
  { id: "att3", label: "persons-only", orgIds: [], personIds: ["u2", "u3"] },
  { id: "att4", label: "empty", orgIds: [], personIds: [] },
];

interface RichRelPairEnv {
  readonly pgClient: RichRelClient;
  readonly sqClient: RichRelClient;
}

let richRelEnvPromise: Promise<RichRelPairEnv> | undefined;
async function ensureRichRelEnv(): Promise<RichRelPairEnv> {
  if (richRelEnvPromise === undefined) {
    richRelEnvPromise = (async () => {
      const pg = getPglite();
      nsSeq += 1;
      const ns = `qadv_richrel_${nsSeq}`;
      await pg.exec(`CREATE SCHEMA "${ns}";`);
      const pgClient = createClient({
        schema: richRelSchema,
        driver: new PGliteDriver({ client: pg, namespace: ns }),
      });
      const sqClient = createClient({
        schema: richRelSchema,
        driver: new SQLite3Driver(),
      });
      await push(pgClient);
      await push(sqClient);

      const seed = async (client: RichRelClient) => {
        for (const p of RICH_PERSONS) {
          await client.richPerson.create({ data: { id: p.id, name: p.name } });
        }
        for (const o of RICH_ORGS) {
          await client.richOrg.create({
            data: { id: o.id, title: o.title, parentOrgId: o.parentOrgId },
          });
        }
        for (const m of RICH_MEMBERSHIPS) {
          await client.richMembership.create({
            data: { orgId: m.orgId, personId: m.personId, role: m.role },
          });
        }
        for (const k of RICH_KIDS) {
          await client.richKid.create({
            data: {
              a: k.a,
              b: k.b,
              orgId: k.orgId,
              leadId: k.leadId,
              v: k.v,
            },
          });
        }
        for (const t of RICH_TAGS) {
          await client.richTag.create({
            data: {
              id: t.id,
              label: t.label,
              ...(t.orgIds.length > 0
                ? { orgs: { connect: t.orgIds.map((id) => ({ id })) } }
                : {}),
            },
          });
        }
        for (const n of RICH_NOTES) {
          await client.richNote.create({
            data: {
              id: n.id,
              text: n.text,
              ...(n.target !== null
                ? {
                    target: {
                      connect: {
                        type: n.target.type,
                        where: { id: n.target.id },
                      },
                    },
                  }
                : {}),
            },
          });
        }
        for (const att of RICH_ATTACHMENTS) {
          const connects = [
            ...att.orgIds.map((id) => ({
              type: "org" as const,
              where: { id },
            })),
            ...att.personIds.map((id) => ({
              type: "person" as const,
              where: { id },
            })),
          ];
          await client.richAttachment.create({
            data: {
              id: att.id,
              label: att.label,
              ...(connects.length > 0
                ? { targets: { connect: connects } }
                : {}),
            },
          });
        }
      };

      await seed(pgClient);
      await seed(sqClient);
      return { pgClient, sqClient };
    })();
  }
  return richRelEnvPromise;
}

type RichRelSpec =
  | {
      readonly kind: "compositePk";
      readonly dir: "asc" | "desc";
      readonly cursorIdx: number | null;
      readonly take: number;
      readonly skip: number;
      readonly leadFilter: "any" | "null" | "ada" | "notAda";
      readonly lookupIdx: number;
    }
  | {
      readonly kind: "throughJunction";
      readonly quantifier: "some" | "every" | "none";
      readonly memberName: "Ada" | "Lin" | "Zoe";
      readonly memberTake: number;
      readonly memberSkip: number;
    }
  | {
      readonly kind: "selfAndM2m";
      readonly parentFilter: "any" | "null" | "alpha" | "notAlpha";
      readonly subFilter: "any" | "some" | "none";
      readonly tagFilter: "any" | "someCore" | "everyCore" | "noneCore";
    }
  | {
      readonly kind: "polyToOne";
      readonly targetFilter:
        | "any"
        | "null"
        | "orgAny"
        | "orgAlpha"
        | "personNotAda";
      readonly selectMode: "all" | "orgOnly" | "projectedBoth";
    }
  | {
      readonly kind: "polyToMany";
      readonly quantifier: "some" | "every" | "none";
      readonly variant: "org" | "person";
      readonly predicateMode: "bare" | "isMatch" | "isNotMatch";
      readonly envelopeMode: "all" | "onlyOrg" | "variantsOrdered";
    };

const richRelSpecArb: fc.Arbitrary<RichRelSpec> = fc.oneof(
  fc.record({
    kind: fc.constant("compositePk" as const),
    dir: fc.constantFrom<"asc" | "desc">("asc", "desc"),
    cursorIdx: fc.constantFrom<number | null>(null, 0, 1, 2, 3, 4),
    take: fc.constantFrom(1, 2, 3, -2),
    skip: fc.constantFrom(0, 1),
    leadFilter: fc.constantFrom<"any" | "null" | "ada" | "notAda">(
      "any",
      "null",
      "ada",
      "notAda"
    ),
    lookupIdx: fc.constantFrom(0, 1, 2, 3, 4),
  }),
  fc.record({
    kind: fc.constant("throughJunction" as const),
    quantifier: fc.constantFrom<"some" | "every" | "none">(
      "some",
      "every",
      "none"
    ),
    memberName: fc.constantFrom<"Ada" | "Lin" | "Zoe">("Ada", "Lin", "Zoe"),
    memberTake: fc.constantFrom(1, 2),
    memberSkip: fc.constantFrom(0, 1),
  }),
  fc.record({
    kind: fc.constant("selfAndM2m" as const),
    parentFilter: fc.constantFrom<"any" | "null" | "alpha" | "notAlpha">(
      "any",
      "null",
      "alpha",
      "notAlpha"
    ),
    subFilter: fc.constantFrom<"any" | "some" | "none">("any", "some", "none"),
    tagFilter: fc.constantFrom<"any" | "someCore" | "everyCore" | "noneCore">(
      "any",
      "someCore",
      "everyCore",
      "noneCore"
    ),
  }),
  fc.record({
    kind: fc.constant("polyToOne" as const),
    targetFilter: fc.constantFrom<
      "any" | "null" | "orgAny" | "orgAlpha" | "personNotAda"
    >("any", "null", "orgAny", "orgAlpha", "personNotAda"),
    selectMode: fc.constantFrom<"all" | "orgOnly" | "projectedBoth">(
      "all",
      "orgOnly",
      "projectedBoth"
    ),
  }),
  fc.record({
    kind: fc.constant("polyToMany" as const),
    quantifier: fc.constantFrom<"some" | "every" | "none">(
      "some",
      "every",
      "none"
    ),
    variant: fc.constantFrom<"org" | "person">("org", "person"),
    predicateMode: fc.constantFrom<"bare" | "isMatch" | "isNotMatch">(
      "bare",
      "isMatch",
      "isNotMatch"
    ),
    envelopeMode: fc.constantFrom<"all" | "onlyOrg" | "variantsOrdered">(
      "all",
      "onlyOrg",
      "variantsOrdered"
    ),
  })
);

function cmpStrBin(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function expectedRichRel(spec: RichRelSpec): unknown {
  const orgById = new Map(RICH_ORGS.map((o) => [o.id, o]));
  const personById = new Map(RICH_PERSONS.map((p) => [p.id, p]));

  if (spec.kind === "compositePk") {
    const target = RICH_KIDS[spec.lookupIdx]!;
    const uniqueHit = {
      a: target.a,
      b: target.b,
      v: target.v,
      org: { id: target.orgId, title: orgById.get(target.orgId)!.title },
      lead: target.leadId
        ? { id: target.leadId, name: personById.get(target.leadId)!.name }
        : null,
    };

    const filtered = RICH_KIDS.filter((k) => {
      if (spec.leadFilter === "any") return true;
      if (spec.leadFilter === "null") return k.leadId === null;
      const lead = k.leadId ? personById.get(k.leadId) : undefined;
      if (spec.leadFilter === "ada") return lead?.name === "Ada";
      // isNot on nullable relation: matches NULL FK or non-matching lead
      return lead === undefined || lead.name !== "Ada";
    });
    const mult = spec.dir === "asc" ? 1 : -1;
    const sorted = [...filtered].sort(
      (x, y) => mult * (cmpStrBin(x.a, y.a) || cmpStrBin(x.b, y.b))
    );

    let sliced: RichKidRow[];
    if (spec.cursorIdx !== null) {
      const c = RICH_KIDS[spec.cursorIdx]!;
      const cmpToCursor = (r: RichKidRow) =>
        mult * (cmpStrBin(r.a, c.a) || cmpStrBin(r.b, c.b));
      if (spec.take >= 0) {
        const atOrAfter = sorted.filter((r) => cmpToCursor(r) >= 0);
        sliced = atOrAfter.slice(spec.skip, spec.skip + spec.take);
      } else {
        const atOrBefore = sorted.filter((r) => cmpToCursor(r) <= 0);
        const end = atOrBefore.length - spec.skip;
        const start = Math.max(0, end + spec.take);
        sliced = end <= 0 ? [] : atOrBefore.slice(start, end);
      }
    } else if (spec.take >= 0) {
      sliced = sorted.slice(spec.skip, spec.skip + spec.take);
    } else {
      const end = sorted.length - spec.skip;
      const start = Math.max(0, end + spec.take);
      sliced = end <= 0 ? [] : sorted.slice(start, end);
    }

    return {
      uniqueHit,
      rows: sliced.map((k) => ({
        a: k.a,
        b: k.b,
        v: k.v,
        orgTitle: orgById.get(k.orgId)!.title,
        leadName: k.leadId ? personById.get(k.leadId)!.name : null,
      })),
    };
  }

  if (spec.kind === "throughJunction") {
    const membersOfOrg = (orgId: string) =>
      RICH_MEMBERSHIPS.filter((m) => m.orgId === orgId)
        .map((m) => personById.get(m.personId)!)
        .sort((x, y) => cmpStrBin(x.id, y.id));

    const matchingOrgs = RICH_ORGS.filter((o) => {
      const members = membersOfOrg(o.id);
      const pred = (p: RichPersonRow) => p.name === spec.memberName;
      if (spec.quantifier === "some") return members.some(pred);
      if (spec.quantifier === "every") return members.every(pred);
      return !members.some(pred);
    }).sort((x, y) => cmpStrBin(x.id, y.id));

    const orgsOut = matchingOrgs.map((o) => {
      const members = membersOfOrg(o.id);
      return {
        id: o.id,
        title: o.title,
        members: members
          .slice(spec.memberSkip, spec.memberSkip + spec.memberTake)
          .map((p) => ({ id: p.id, name: p.name })),
        _count: {
          members: members.filter((p) => p.name === spec.memberName).length,
          kids: RICH_KIDS.filter((k) => k.orgId === o.id && k.v >= 20).length,
          notes: RICH_NOTES.filter(
            (n) => n.target?.type === "org" && n.target.id === o.id
          ).length,
        },
      };
    });

    const inversePersons = RICH_PERSONS.filter((p) => {
      const orgs = RICH_MEMBERSHIPS.filter((m) => m.personId === p.id).map(
        (m) => orgById.get(m.orgId)!
      );
      if (spec.quantifier === "some") {
        return orgs.some((o) => o.title === "Alpha");
      }
      if (spec.quantifier === "every") {
        return orgs.every((o) => o.title === "Alpha");
      }
      return !orgs.some((o) => o.title === "Alpha");
    })
      .sort((x, y) => cmpStrBin(x.id, y.id))
      .map((p) => p.id);

    return { orgsOut, inversePersons };
  }

  if (spec.kind === "selfAndM2m") {
    const tagsOfOrg = (orgId: string) =>
      RICH_TAGS.filter((t) => t.orgIds.includes(orgId)).sort((x, y) =>
        cmpStrBin(x.id, y.id)
      );
    const subsOfOrg = (orgId: string) =>
      RICH_ORGS.filter((o) => o.parentOrgId === orgId).sort((x, y) =>
        cmpStrBin(x.id, y.id)
      );

    return RICH_ORGS.filter((o) => {
      const parent = o.parentOrgId ? orgById.get(o.parentOrgId)! : null;
      if (spec.parentFilter === "null" && parent !== null) return false;
      if (spec.parentFilter === "alpha" && parent?.title !== "Alpha")
        return false;
      if (spec.parentFilter === "notAlpha" && parent?.title === "Alpha")
        return false;

      const subs = subsOfOrg(o.id);
      if (spec.subFilter === "some" && subs.length === 0) return false;
      if (spec.subFilter === "none" && subs.length > 0) return false;

      const tags = tagsOfOrg(o.id);
      if (
        spec.tagFilter === "someCore" &&
        !tags.some((t) => t.label === "core")
      ) {
        return false;
      }
      if (
        spec.tagFilter === "everyCore" &&
        !tags.every((t) => t.label === "core")
      ) {
        return false;
      }
      if (
        spec.tagFilter === "noneCore" &&
        tags.some((t) => t.label === "core")
      ) {
        return false;
      }
      return true;
    })
      .sort((x, y) => cmpStrBin(x.id, y.id))
      .map((o) => ({
        id: o.id,
        parentId: o.parentOrgId,
        subIds: subsOfOrg(o.id).map((s) => s.id),
        tagLabels: tagsOfOrg(o.id).map((t) => t.label),
      }));
  }

  if (spec.kind === "polyToOne") {
    return RICH_NOTES.filter((n) => {
      if (spec.targetFilter === "any") return true;
      if (spec.targetFilter === "null") return n.target === null;
      if (spec.targetFilter === "orgAny") return n.target?.type === "org";
      if (spec.targetFilter === "orgAlpha") {
        return (
          n.target?.type === "org" &&
          orgById.get(n.target.id)!.title === "Alpha"
        );
      }
      // personNotAda: { target: { type: "person", isNot: { name: "Ada" } } }
      return (
        n.target?.type === "person" &&
        personById.get(n.target.id)!.name !== "Ada"
      );
    })
      .sort((x, y) => cmpStrBin(x.id, y.id))
      .map((n) => {
        let target: unknown = null;
        if (n.target !== null) {
          if (n.target.type === "org") {
            const o = orgById.get(n.target.id)!;
            target =
              spec.selectMode === "all"
                ? {
                    type: "org",
                    data: {
                      id: o.id,
                      title: o.title,
                      parentOrgId: o.parentOrgId,
                    },
                  }
                : { type: "org", data: { id: o.id, title: o.title } };
          } else {
            // Unnamed variant arms on polymorphic `toOne` keep their default
            // scalar projection (unlike `only: [...]` on polymorphic `toMany`).
            const p = personById.get(n.target.id)!;
            target = { type: "person", data: { id: p.id, name: p.name } };
          }
        }
        return { id: n.id, text: n.text, target };
      });
  }

  // polyToMany
  const matchVariantItem = (
    att: RichAttachmentRow,
    variant: "org" | "person",
    predicateMode: "bare" | "isMatch" | "isNotMatch"
  ): boolean[] => {
    const items: { type: "org" | "person"; id: string }[] = [
      ...att.orgIds.map((id) => ({ type: "org" as const, id })),
      ...att.personIds.map((id) => ({ type: "person" as const, id })),
    ];
    return items.map((item) => {
      if (item.type !== variant) return false;
      if (predicateMode === "bare") return true;
      if (variant === "org") {
        const isAlpha = orgById.get(item.id)!.title === "Alpha";
        return predicateMode === "isMatch" ? isAlpha : !isAlpha;
      }
      const isAda = personById.get(item.id)!.name === "Ada";
      return predicateMode === "isMatch" ? isAda : !isAda;
    });
  };

  return RICH_ATTACHMENTS.filter((att) => {
    const flags = matchVariantItem(att, spec.variant, spec.predicateMode);
    if (spec.quantifier === "some") return flags.some(Boolean);
    if (spec.quantifier === "every") return flags.every(Boolean);
    return !flags.some(Boolean);
  })
    .sort((x, y) => cmpStrBin(x.id, y.id))
    .map((att) => {
      const orgRows = [...att.orgIds]
        .map((id) => orgById.get(id)!)
        .sort((x, y) =>
          spec.envelopeMode === "variantsOrdered"
            ? cmpStrBin(y.id, x.id)
            : cmpStrBin(x.id, y.id)
        );
      const personRows = [...att.personIds]
        .map((id) => personById.get(id)!)
        .sort((x, y) =>
          spec.envelopeMode === "variantsOrdered"
            ? cmpStrBin(y.id, x.id)
            : cmpStrBin(x.id, y.id)
        );

      const targets: unknown[] = [];
      for (const o of spec.envelopeMode === "variantsOrdered"
        ? orgRows.slice(0, 1)
        : orgRows) {
        targets.push(
          spec.envelopeMode === "all"
            ? {
                type: "org",
                data: {
                  id: o.id,
                  title: o.title,
                  parentOrgId: o.parentOrgId,
                },
              }
            : { type: "org", data: { id: o.id, title: o.title } }
        );
      }
      if (spec.envelopeMode !== "onlyOrg") {
        for (const p of spec.envelopeMode === "variantsOrdered"
          ? personRows.slice(0, 1)
          : personRows) {
          targets.push({ type: "person", data: { id: p.id, name: p.name } });
        }
      }

      return {
        id: att.id,
        label: att.label,
        targets,
        totalTargets: att.orgIds.length + att.personIds.length,
      };
    });
}

async function runRichRelOnClient(
  client: RichRelClient,
  spec: RichRelSpec
): Promise<unknown> {
  if (spec.kind === "compositePk") {
    const target = RICH_KIDS[spec.lookupIdx]!;
    const uniqueHit = await client.richKid.findUnique({
      where: { a_b: { a: target.a, b: target.b } },
      select: {
        a: true,
        b: true,
        v: true,
        org: { select: { id: true, title: true } },
        lead: { select: { id: true, name: true } },
      },
    });
    const cursorRow =
      spec.cursorIdx !== null ? RICH_KIDS[spec.cursorIdx]! : null;
    const where =
      spec.leadFilter === "any"
        ? undefined
        : spec.leadFilter === "null"
          ? { lead: null }
          : spec.leadFilter === "ada"
            ? { lead: { is: { name: "Ada" } } }
            : { lead: { isNot: { name: "Ada" } } };
    const rows = await client.richKid.findMany({
      ...(where !== undefined ? { where } : {}),
      orderBy: [{ a: spec.dir }, { b: spec.dir }],
      ...(cursorRow !== null
        ? { cursor: { a_b: { a: cursorRow.a, b: cursorRow.b } } }
        : {}),
      take: spec.take,
      skip: spec.skip,
      select: {
        a: true,
        b: true,
        v: true,
        org: { select: { title: true } },
        lead: { select: { name: true } },
      },
    });
    return {
      uniqueHit,
      rows: rows.map((r) => ({
        a: r.a,
        b: r.b,
        v: r.v,
        orgTitle: r.org.title,
        leadName: r.lead?.name ?? null,
      })),
    };
  }

  if (spec.kind === "throughJunction") {
    const memberFilter =
      spec.quantifier === "some"
        ? { some: { name: spec.memberName } }
        : spec.quantifier === "every"
          ? { every: { name: spec.memberName } }
          : { none: { name: spec.memberName } };
    const orgsOut = await client.richOrg.findMany({
      where: { members: memberFilter },
      orderBy: { id: "asc" },
      select: {
        id: true,
        title: true,
        members: {
          orderBy: { id: "asc" },
          take: spec.memberTake,
          skip: spec.memberSkip,
          select: { id: true, name: true },
        },
        _count: {
          select: {
            members: { where: { name: spec.memberName } },
            kids: { where: { v: { gte: 20 } } },
            notes: true,
          },
        },
      },
    });
    const orgFilter =
      spec.quantifier === "some"
        ? { some: { title: "Alpha" } }
        : spec.quantifier === "every"
          ? { every: { title: "Alpha" } }
          : { none: { title: "Alpha" } };
    const inversePersons = (
      await client.richPerson.findMany({
        where: { orgs: orgFilter },
        orderBy: { id: "asc" },
        select: { id: true },
      })
    ).map((p) => p.id);
    return { orgsOut, inversePersons };
  }

  if (spec.kind === "selfAndM2m") {
    const where: Record<string, unknown> = {};
    if (spec.parentFilter === "null") where.parentOrg = null;
    else if (spec.parentFilter === "alpha")
      where.parentOrg = { is: { title: "Alpha" } };
    else if (spec.parentFilter === "notAlpha")
      where.parentOrg = { isNot: { title: "Alpha" } };

    if (spec.subFilter === "some") where.subOrgs = { some: {} };
    else if (spec.subFilter === "none") where.subOrgs = { none: {} };

    if (spec.tagFilter === "someCore") where.tags = { some: { label: "core" } };
    else if (spec.tagFilter === "everyCore")
      where.tags = { every: { label: "core" } };
    else if (spec.tagFilter === "noneCore")
      where.tags = { none: { label: "core" } };

    const rows = await client.richOrg.findMany({
      where,
      orderBy: { id: "asc" },
      select: {
        id: true,
        parentOrg: { select: { id: true } },
        subOrgs: { orderBy: { id: "asc" }, select: { id: true } },
        tags: { orderBy: { id: "asc" }, select: { label: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      parentId: r.parentOrg?.id ?? null,
      subIds: r.subOrgs.map((s) => s.id),
      tagLabels: r.tags.map((t) => t.label),
    }));
  }

  if (spec.kind === "polyToOne") {
    const where =
      spec.targetFilter === "any"
        ? undefined
        : spec.targetFilter === "null"
          ? { target: null }
          : spec.targetFilter === "orgAny"
            ? { target: { type: "org" as const } }
            : spec.targetFilter === "orgAlpha"
              ? { target: { type: "org" as const, is: { title: "Alpha" } } }
              : {
                  target: {
                    type: "person" as const,
                    isNot: { name: "Ada" },
                  },
                };
    const targetSelect =
      spec.selectMode === "all"
        ? true
        : spec.selectMode === "orgOnly"
          ? { org: { select: { id: true, title: true } } }
          : {
              org: { select: { id: true, title: true } },
              person: { select: { id: true, name: true } },
            };
    return client.richNote.findMany({
      ...(where !== undefined ? { where } : {}),
      orderBy: { id: "asc" },
      select: {
        id: true,
        text: true,
        target: targetSelect,
      },
    });
  }

  // polyToMany
  const tagged =
    spec.variant === "org"
      ? spec.predicateMode === "bare"
        ? { type: "org" as const }
        : spec.predicateMode === "isMatch"
          ? { type: "org" as const, is: { title: "Alpha" } }
          : { type: "org" as const, isNot: { title: "Alpha" } }
      : spec.predicateMode === "bare"
        ? { type: "person" as const }
        : spec.predicateMode === "isMatch"
          ? { type: "person" as const, is: { name: "Ada" } }
          : { type: "person" as const, isNot: { name: "Ada" } };

  const targetsSelect =
    spec.envelopeMode === "all"
      ? true
      : spec.envelopeMode === "onlyOrg"
        ? {
            only: ["org" as const],
            variants: { org: { select: { id: true, title: true } } },
          }
        : {
            variants: {
              org: {
                select: { id: true, title: true },
                orderBy: { id: "desc" as const },
                take: 1,
              },
              person: {
                select: { id: true, name: true },
                orderBy: { id: "desc" as const },
                take: 1,
              },
            },
          };

  const rows = await client.richAttachment.findMany({
    where: { targets: { [spec.quantifier]: tagged } },
    orderBy: { id: "asc" },
    select: {
      id: true,
      label: true,
      targets: targetsSelect,
      _count: { select: { targets: true } },
    },
  });

  // Normalize per-variant order for `all` / `onlyOrg` (no explicit orderBy on variant)
  const sortTargetsIfUnordered = (items: readonly unknown[]) => {
    if (spec.envelopeMode === "variantsOrdered") return items;
    const orgs = items
      .filter((x) => (x as { type: string }).type === "org")
      .sort((a, b) =>
        cmpStrBin(
          (a as { data: { id: string } }).data.id,
          (b as { data: { id: string } }).data.id
        )
      );
    const persons = items
      .filter((x) => (x as { type: string }).type === "person")
      .sort((a, b) =>
        cmpStrBin(
          (a as { data: { id: string } }).data.id,
          (b as { data: { id: string } }).data.id
        )
      );
    return [...orgs, ...persons];
  };

  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    targets: sortTargetsIfUnordered(r.targets),
    totalTargets: r._count.targets,
  }));
}

oracleProperty<RichRelSpec, unknown>({
  id: "viborm.query.rich-schema-relations-differential",
  law: {
    statement:
      "Reads over composite PKs (with hostile delimiter keys), explicit `through` junctions, self-relations, implicit M2M, polymorphic `toOne`, and polymorphic `toMany` (including quantifiers, `_count`, variant envelopes, and compound cursors) agree identically across PGlite, SQLite3, and the pure JS reference model.",
    authority:
      "docs/content/docs/schema/relations/polymorphic.mdx — Read the direct relation, Read a collection slot; docs/content/docs/schema/relations/many-to-many.mdx — Querying Many-to-Many, Self-Referential Many-to-Many; docs/content/docs/client/pagination.mdx — Cursor queries are deterministic",
    limits:
      "Read-only differential over a seeded rich-topology dataset (no concurrent writes).",
  },
  owns: [
    "src/query-engine/raptor3/shared/sql-queries.ts",
    "src/query-engine/raptor3/shared/query.ts",
    "src/query-engine/raptor3/shared/storage.ts",
    "src/query-engine/raptor3/shared/terms.ts",
    "src/query-engine/raptor3/commands/index.ts",
  ],
  histories: {
    fixed: [
      {
        name: "composite-pk-hostile-cursor-backward",
        history: {
          kind: "compositePk",
          dir: "desc",
          cursorIdx: 2,
          take: -2,
          skip: 0,
          leadFilter: "notAda",
          lookupIdx: 1,
        },
      },
      {
        name: "through-junction-every-vacuous-and-count",
        history: {
          kind: "throughJunction",
          quantifier: "every",
          memberName: "Ada",
          memberTake: 1,
          memberSkip: 0,
        },
      },
      {
        name: "poly-to-many-every-and-variants-ordered",
        history: {
          kind: "polyToMany",
          quantifier: "every",
          variant: "org",
          predicateMode: "isMatch",
          envelopeMode: "variantsOrdered",
        },
      },
    ],
    arbitrary: richRelSpecArb,
    fixedSeeds: [20_261_214],
    runs: 35,
    bases: 2,
    states: [
      "compositePkCursorAndUnique",
      "throughJunctionQuantifiersAndCount",
      "selfAndImplicitM2mNestedSelect",
      "polymorphicToOneFilterAndSelect",
      "polymorphicToManyQuantifierAndEnvelope",
    ],
    constructed: [
      {
        name: "composite-pk-cursor",
        enters: ["compositePkCursorAndUnique"],
        build: () => ({
          kind: "compositePk",
          dir: "asc",
          cursorIdx: 1,
          take: 2,
          skip: 1,
          leadFilter: "any",
          lookupIdx: 0,
        }),
      },
      {
        name: "through-junction-quantifier",
        enters: ["throughJunctionQuantifiersAndCount"],
        build: () => ({
          kind: "throughJunction",
          quantifier: "some",
          memberName: "Ada",
          memberTake: 2,
          memberSkip: 0,
        }),
      },
      {
        name: "self-and-m2m",
        enters: ["selfAndImplicitM2mNestedSelect"],
        build: () => ({
          kind: "selfAndM2m",
          parentFilter: "alpha",
          subFilter: "some",
          tagFilter: "someCore",
        }),
      },
      {
        name: "poly-to-one",
        enters: ["polymorphicToOneFilterAndSelect"],
        build: () => ({
          kind: "polyToOne",
          targetFilter: "personNotAda",
          selectMode: "projectedBoth",
        }),
      },
      {
        name: "poly-to-many",
        enters: ["polymorphicToManyQuantifierAndEnvelope"],
        build: () => ({
          kind: "polyToMany",
          quantifier: "some",
          variant: "org",
          predicateMode: "isMatch",
          envelopeMode: "variantsOrdered",
        }),
      },
    ],
  },
  reached: (spec, trace) => {
    if (trace.some((o) => o.checkpoint === "error")) return [];
    const pg = trace.find((o) => o.checkpoint === "pglite")?.value;
    if (pg === undefined) return [];
    switch (spec.kind) {
      case "compositePk":
        return ["compositePkCursorAndUnique"];
      case "throughJunction":
        return ["throughJunctionQuantifiersAndCount"];
      case "selfAndM2m":
        return ["selfAndImplicitM2mNestedSelect"];
      case "polyToOne":
        return ["polymorphicToOneFilterAndSelect"];
      case "polyToMany":
        return ["polymorphicToManyQuantifierAndEnvelope"];
      default: {
        const exhaustive: never = spec;
        return exhaustive;
      }
    }
  },
  model: expectedRichRel,
  driver: async (spec, observe) => {
    try {
      const { pgClient, sqClient } = await ensureRichRelEnv();
      const pgRes = await runRichRelOnClient(pgClient, spec);
      const sqRes = await runRichRelOnClient(sqClient, spec);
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
        `rich-schema query oracle failed: ${String(err)}`,
        "rich-schema read matches pure reference model"
      );
    }
    for (const dialect of ["pglite", "sqlite3"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} matches pure rich-schema read model`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects dropped polymorphic variant arm on pglite",
      law: "pglite matches pure rich-schema read model",
      history: { fixed: "poly-to-many-every-and-variants-ordered" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: [],
              }
            : o
        ),
    },
  ],
});
