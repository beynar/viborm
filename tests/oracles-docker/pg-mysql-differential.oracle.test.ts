import {
  createClient,
  type VibORMClient,
  type VibORMConfig,
} from "@client/client";
import type { MySQL2Driver } from "@drivers/mysql2";
import type { PgDriver } from "@drivers/pg";
import { createMigrationClient } from "@migrations";
import { introspectSchema } from "@migrations/introspect";
import { pushV1 as push } from "@migrations/push-v1";
import { DbNull, JsonNull, s } from "@schema";
import type { Schema } from "@schema/hydration";
import { parseSchema, serializeSchema } from "@schema/json";
import type { AnyModel } from "@schema/model";
import type { ModelShape } from "@schema/model/helper";
import { permissions } from "@src/permissions";
import { v } from "@src/validation";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import {
  MYSQL_DOCKER_URL,
  mysqlAdminExec,
  PG_DOCKER_URL,
  pgAdminExec,
  withIsolatedMysqlDatabase,
  withIsolatedPgNamespace,
} from "@tests/fixtures/docker-oracles";
import fc from "fast-check";
import { afterAll, describe } from "vitest";

/**
 * Docker Oracle Suite — Real PostgreSQL 16 vs MySQL 8.4 Differential Parity.
 *
 * Excluded from credential-free PR CI (`tests/oracles-docker/`); runs in the
 * dedicated `oracles-docker` Vitest project and in `nightly-docker-oracles`.
 *
 * Covers:
 * 1. `viborm.docker.pg-mysql-query-parity`:
 *    Real PostgreSQL (`PgDriver`) === real MySQL 8.4 (`MySQL2Driver`) ===
 *    independent pure JS reference model across:
 *    - Tricky scalars: `Decimal(12, 2)` (negatives, zeros, large values),
 *      `DateTime` (UTC millisecond boundaries), `Json` (`path`, `equals`,
 *      `string_contains` with LIKE metacharacters `%`, `_`, `\`,
 *      `array_contains`, `DbNull` vs `JsonNull` vs missing path), Unicode &
 *      case-sensitive strings (`Éclair`/`éclair`/`café`/`CAFÉ`), booleans, NULLs;
 *    - `aggregate`, `groupBy` + `having` + aggregate `orderBy` + `take`/`skip`;
 *    - Forward & backward `cursor` pagination + `nulls: "first" | "last"`;
 *    - `distinct` + `orderBy` + `take`/`skip` (including `skip` without `take`);
 *    - 3-level relational quantifiers (`some`/`every`/`none`/`is`/`isNot` +
 *      3-valued `AND`/`OR`/`NOT`);
 *    - Multi-tenant RBAC `permissions` (`$access`, read-gated fields, relational
 *      anti-leakage probes).
 * 2. `viborm.docker.pg-mysql-migrations-and-legacy-introspect`:
 *    - Randomized rich schema roundtrip (`pushV1 -> introspectSchema ->
 *      parseSchema({ validate: true }) -> pushV1 (DB2) -> introspectSchema (DB2)`)
 *      on BOTH PostgreSQL 16 and MySQL 8.4 (0 drift, canonical JSON idempotence,
 *      identical documents, `dryRun` = `noop`, native PG & MySQL enums,
 *      composite PK/FK/uniques/indexes, M:N junction).
 *    - Hand-written "dirty" legacy DDL (tables without PK, non-default
 *      collations, triggers, CHECK constraints, partial indexes, `VARCHAR(50)`,
 *      `TINYINT(1)`): proves `introspectSchema` never crashes, classifies
 *      `skipped`/`warnings`, and yields a parseable schema usable for live reads.
 */

const HAS_DOCKER_DBS = Boolean(PG_DOCKER_URL && MYSQL_DOCKER_URL);
const describeDocker = HAS_DOCKER_DBS ? describe : describe.skip;

// =============================================================================
// 1. Query, Scalar, JSON, Cursor, Distinct, 3-Level Relations & RBAC Parity
// =============================================================================

const orgModel = s.model({
  id: s.string().id(),
  name: s.string(),
  region: s.string().nullable(),
  entries: s.toMany(() => entryModel),
});

const entryModel = s.model({
  id: s.string().id(),
  orgId: s.string().nullable(),
  category: s.string().nullable(),
  active: s.boolean(),
  visibility: s.string(), // "public" | "team" | "private"
  ownerId: s.string(),
  secret: s.string(),
  qty: s.int().nullable(),
  amount: s.decimal({ precision: 12, scale: 2 }).nullable(),
  label: s.string().nullable(),
  createdAt: s.dateTime().nullable(),
  meta: s.json().nullable(),
  org: s
    .toOne(() => orgModel)
    .fields("orgId")
    .references("id")
    .onDelete("setNull"),
  notes: s.toMany(() => noteModel),
});

const noteModel = s.model({
  id: s.string().id(),
  entryId: s.string(),
  orgId: s.string().nullable(),
  text: s.string(),
  urgent: s.boolean(),
  entry: s
    .toOne(() => entryModel)
    .fields("entryId")
    .references("id")
    .onDelete("cascade"),
});

const paritySchema = {
  org: orgModel,
  entry: entryModel,
  note: noteModel,
};

type ParityClient = VibORMClient<VibORMConfig<typeof paritySchema>>;

const rbacActorSchema = v.object({
  id: v.string(),
  orgId: v.string(),
  role: v.union([v.literal("admin"), v.literal("member"), v.literal("guest")]),
});

const dockerPolicy = permissions({
  actor: rbacActorSchema,
  tenant: {
    field: "orgId",
    actor: "orgId",
  },
  models: {
    org: {
      actions: { read: [] },
      read: true,
    },
    entry: {
      mandatory: { orgId: { actor: "orgId" } },
      actions: { read: [], readSecret: ["read"] },
      fields: {
        secret: { read: "readSecret" },
      },
      read: {
        OR: [
          { actor: { role: "admin" } },
          { visibility: "public" },
          {
            AND: [
              { actor: { role: "member" } },
              {
                OR: [{ visibility: "team" }, { ownerId: { actor: "id" } }],
              },
            ],
          },
        ],
      },
      readSecret: {
        OR: [{ actor: { role: "admin" } }, { ownerId: { actor: "id" } }],
      },
    },
    note: {
      mandatory: { orgId: { actor: "orgId" } },
      actions: { read: [] },
      read: {
        OR: [{ actor: { role: "admin" } }, { urgent: false }],
      },
    },
  },
});

// Clean shared environment lifecycle using explicit admin helpers so we never
// leak nested closures or orphan schemas/databases.
let activeParityEnv:
  | {
      readonly pgClient: ParityClient;
      readonly mysqlClient: ParityClient;
      readonly pgNamespace: string;
      readonly mysqlDb: string;
    }
  | undefined;

async function ensureParityEnv() {
  if (activeParityEnv !== undefined) return activeParityEnv;

  const { PgDriver: PgDriverClass } = await import("@drivers/pg");
  const { MySQL2Driver: MySQL2DriverClass } = await import("@drivers/mysql2");
  const { withMysqlDatabase, withPgJitOff } = await import(
    "@tests/fixtures/docker-oracles"
  );
  const { randomBytes } = await import("node:crypto");

  const suffix = randomBytes(5).toString("hex");
  const pgNamespace = `od_qp_${suffix}`;
  const mysqlDb = `od_qp_${suffix}`;

  await pgAdminExec(PG_DOCKER_URL, `CREATE SCHEMA "${pgNamespace}"`);
  await mysqlAdminExec(MYSQL_DOCKER_URL, `CREATE DATABASE \`${mysqlDb}\``);

  const pgDriver = new PgDriverClass({
    databaseUrl: withPgJitOff(PG_DOCKER_URL),
    namespace: pgNamespace,
  });
  const mysqlDriver = new MySQL2DriverClass({
    databaseUrl: withMysqlDatabase(MYSQL_DOCKER_URL, mysqlDb),
    migrationNamespaceAttestation: "non-redirecting",
  });

  const pgClient = createClient({ schema: paritySchema, driver: pgDriver });
  const mysqlClient = createClient({
    schema: paritySchema,
    driver: mysqlDriver,
  });

  await push(pgClient);
  await push(mysqlClient);

  activeParityEnv = { pgClient, mysqlClient, pgNamespace, mysqlDb };
  return activeParityEnv;
}

afterAll(async () => {
  if (activeParityEnv === undefined) return;
  const env = activeParityEnv;
  activeParityEnv = undefined;
  try {
    await env.pgClient.$disconnect();
  } finally {
    try {
      await env.mysqlClient.$disconnect();
    } finally {
      await pgAdminExec(
        PG_DOCKER_URL,
        `DROP SCHEMA IF EXISTS "${env.pgNamespace}" CASCADE`
      );
      await mysqlAdminExec(
        MYSQL_DOCKER_URL,
        `DROP DATABASE IF EXISTS \`${env.mysqlDb}\``
      );
    }
  }
});

// =============================================================================
// Dataset Model & Pure JS Reference Engine
// =============================================================================

interface SeedOrg {
  readonly id: string;
  readonly name: string;
  readonly region: string | null;
}

type JsonMeta =
  | {
      readonly tag: string;
      readonly count: number;
      readonly nested: { readonly label: string };
      readonly items: readonly string[];
    }
  | "JSON_NULL"
  | null;

interface SeedEntry {
  readonly id: string;
  readonly orgId: string | null;
  readonly category: string | null;
  readonly active: boolean;
  readonly visibility: "public" | "team" | "private";
  readonly ownerId: string;
  readonly secret: string;
  readonly qty: number | null;
  readonly amount: string | null;
  readonly label: string | null;
  readonly createdAtIso: string | null;
  readonly meta: JsonMeta;
}

interface SeedNote {
  readonly id: string;
  readonly entryId: string;
  readonly orgId: string | null;
  readonly text: string;
  readonly urgent: boolean;
}

interface RawNoteSpec {
  readonly entryIdx: number;
  readonly text: string;
  readonly urgent: boolean;
}

interface RawEntrySpec {
  readonly orgId: string | null;
  readonly category: string | null;
  readonly active: boolean;
  readonly visibility: "public" | "team" | "private";
  readonly ownerId: string;
  readonly qty: number | null;
  readonly amount: string | null;
  readonly label: string | null;
  readonly createdAtIso: string | null;
  readonly meta: JsonMeta;
}

interface QueryParityHistory {
  readonly entries: readonly RawEntrySpec[];
  readonly notes: readonly RawNoteSpec[];
  readonly cursorField: "qty" | "amount" | "label" | "createdAt";
  readonly cursorDir: "asc" | "desc";
  readonly cursorNulls: "first" | "last";
  readonly cursorTake: number;
  readonly cursorSkip: 0 | 1 | 2;
  readonly cursorAnchorIdx: number;
  readonly distinctSkip: 0 | 1 | 2;
  readonly jsonNeedle: string;
  readonly jsonArrayNeedle: string;
  readonly minGroupCount: 1 | 2;
  readonly actorRole: "admin" | "member" | "guest";
  readonly actorId: "u1" | "u2";
  readonly actorOrgId: "o1" | "o2";
}

const FIXED_ORGS: readonly SeedOrg[] = [
  { id: "o1", name: "Org Éclair", region: "eu" },
  { id: "o2", name: "Org Café", region: null },
  { id: "o3", name: "Org Empty", region: "us" },
];

interface MaterializedParityHistory {
  readonly orgs: readonly SeedOrg[];
  readonly entries: readonly SeedEntry[];
  readonly notes: readonly SeedNote[];
  readonly cursorField: QueryParityHistory["cursorField"];
  readonly cursorDir: QueryParityHistory["cursorDir"];
  readonly cursorNulls: QueryParityHistory["cursorNulls"];
  readonly cursorTake: number;
  readonly cursorSkip: 0 | 1 | 2;
  readonly cursorAnchorIdx: number;
  readonly distinctSkip: 0 | 1 | 2;
  readonly jsonNeedle: string;
  readonly jsonArrayNeedle: string;
  readonly minGroupCount: 1 | 2;
  readonly actorRole: QueryParityHistory["actorRole"];
  readonly actorId: QueryParityHistory["actorId"];
  readonly actorOrgId: QueryParityHistory["actorOrgId"];
}

function materializeParityHistory(
  h: QueryParityHistory
): MaterializedParityHistory {
  const entries: SeedEntry[] = h.entries.map((e, i) => ({
    id: `e${i + 1}`,
    orgId: e.orgId,
    category: e.category,
    active: e.active,
    visibility: e.visibility,
    ownerId: e.ownerId,
    secret: `sec-${i + 1}`,
    qty: e.qty,
    amount: e.amount,
    label: e.label,
    createdAtIso: e.createdAtIso,
    meta:
      e.meta === null || e.meta === "JSON_NULL"
        ? e.meta
        : {
            ...e.meta,
            items: [...new Set(e.meta.items)],
          },
  }));
  const notes: SeedNote[] = h.notes.map((n, i) => {
    const targetEntry = entries[n.entryIdx % entries.length]!;
    return {
      id: `n${i + 1}`,
      entryId: targetEntry.id,
      orgId: n.entryIdx % 2 === 0 ? "o1" : "o2",
      text: n.text,
      urgent: n.urgent,
    };
  });
  return {
    ...h,
    orgs: FIXED_ORGS,
    entries,
    notes,
  };
}

const DATE_POOL = [
  "1970-01-01T00:00:00.000Z",
  "2000-02-29T23:59:59.999Z",
  "2025-07-04T12:34:56.789Z",
  "2038-01-19T03:14:07.001Z",
  null,
] as const;

const LABEL_POOL = [
  "alpha",
  "beta",
  "gamma",
  "delta",
  "omega",
  "100%_raw\\path",
  null,
] as const;

const AMOUNT_POOL = [
  "-999999999.99",
  "-12.50",
  "-0.01",
  "0.00",
  "0.05",
  "42.25",
  "999999999.99",
  null,
] as const;

const JSON_TAG_POOL = [
  "100%_exact",
  "under_score",
  "back\\slash",
  "Éclair-café",
  "plain",
] as const;

const JSON_ITEM_POOL = ["alpha", "beta", "Éclair", "100%_tag"] as const;

const rawEntrySpecArb: fc.Arbitrary<RawEntrySpec> = fc.record({
  orgId: fc.constantFrom("o1", "o2", null),
  category: fc.constantFrom("ops", "fin", "rnd", null),
  active: fc.boolean(),
  visibility: fc.constantFrom("public", "team", "private"),
  ownerId: fc.constantFrom("u1", "u2"),
  qty: fc.constantFrom(-10, 0, 5, 25, null),
  amount: fc.constantFrom(...AMOUNT_POOL),
  label: fc.constantFrom(...LABEL_POOL),
  createdAtIso: fc.constantFrom(...DATE_POOL),
  meta: fc.oneof(
    { weight: 1, arbitrary: fc.constant<JsonMeta>(null) },
    { weight: 1, arbitrary: fc.constant<JsonMeta>("JSON_NULL") },
    {
      weight: 4,
      arbitrary: fc.record({
        tag: fc.constantFrom(...JSON_TAG_POOL),
        count: fc.constantFrom(0, 1, 7),
        nested: fc.record({
          label: fc.constantFrom("Éclair", "100%_raw\\x", "café"),
        }),
        items: fc.array(fc.constantFrom(...JSON_ITEM_POOL), {
          minLength: 0,
          maxLength: 3,
        }),
      }),
    }
  ),
});

const queryParityHistoryArb: fc.Arbitrary<QueryParityHistory> = fc.record({
  entries: fc.array(rawEntrySpecArb, { minLength: 4, maxLength: 8 }),
  notes: fc.array(
    fc.record({
      entryIdx: fc.integer({ min: 0, max: 7 }),
      text: fc.constantFrom("urgent-note", "café", "100%_ok"),
      urgent: fc.boolean(),
    }),
    { minLength: 0, maxLength: 10 }
  ),
  cursorField: fc.constantFrom("qty", "amount", "label", "createdAt"),
  cursorDir: fc.constantFrom("asc", "desc"),
  cursorNulls: fc.constantFrom("first", "last"),
  cursorTake: fc.constantFrom(-3, -2, 2, 3),
  cursorSkip: fc.constantFrom(0, 1, 2),
  cursorAnchorIdx: fc.integer({ min: 0, max: 7 }),
  distinctSkip: fc.constantFrom(0, 1, 2),
  jsonNeedle: fc.constantFrom("%_", "\\", "Éclair", "under_"),
  jsonArrayNeedle: fc.constantFrom("Éclair", "100%_tag", "alpha"),
  minGroupCount: fc.constantFrom(1, 2),
  actorRole: fc.constantFrom("admin", "member", "guest"),
  actorId: fc.constantFrom("u1", "u2"),
  actorOrgId: fc.constantFrom("o1", "o2"),
});

// Pure JS decimal helpers (exact cent arithmetic for Decimal(12, 2))
function toCents(dec: string): bigint {
  const neg = dec.startsWith("-");
  const body = neg ? dec.slice(1) : dec;
  const [whole = "0", frac = ""] = body.split(".");
  const padded = `${frac}00`.slice(0, 2);
  const abs = BigInt(whole) * 100n + BigInt(padded);
  return neg ? -abs : abs;
}

function formatCents(cents: bigint): string {
  const neg = cents < 0n;
  const abs = neg ? -cents : cents;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, "0");
  return `${neg ? "-" : ""}${whole.toString()}.${frac}`;
}

function cmpCodepoint(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function cmpNullable<T>(
  a: T | null,
  b: T | null,
  dir: "asc" | "desc",
  nulls: "first" | "last",
  cmpNonNull: (x: T, y: T) => number
): number {
  if (a === null && b === null) return 0;
  if (a === null) return nulls === "first" ? -1 : 1;
  if (b === null) return nulls === "first" ? 1 : -1;
  const c = cmpNonNull(a, b);
  return dir === "asc" ? c : -c;
}

function roundAvg(sum: number, count: number): number | null {
  if (count === 0) return null;
  return Math.round((sum / count) * 1e6) / 1e6;
}

function normalizeDecimalOut(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  const sVal = String(val);
  return formatCents(toCents(sVal));
}

function normalizeAvgOut(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  return Math.round(Number(val) * 1e6) / 1e6;
}

interface ParityObservation {
  readonly aggregateActive: {
    readonly countAll: number;
    readonly countQty: number;
    readonly sumQty: number | null;
    readonly avgQty: number | null;
    readonly minQty: number | null;
    readonly maxQty: number | null;
    readonly sumAmount: string | null;
    readonly minAmount: string | null;
    readonly maxAmount: string | null;
    readonly minDate: string | null;
    readonly maxDate: string | null;
    readonly minLabel: string | null;
    readonly maxLabel: string | null;
  };
  readonly aggregateEmpty: {
    readonly countAll: number;
    readonly sumQty: number | null;
    readonly sumAmount: string | null;
  };
  readonly groupByCategory: readonly {
    readonly category: string | null;
    readonly active: boolean;
    readonly countAll: number;
    readonly sumQty: number | null;
  }[];
  readonly cursorIds: readonly string[];
  readonly distinctSkipIds: readonly string[];
  readonly relSomeEveryNoneOrgIds: readonly string[];
  readonly relNot3ValuedEntryIds: readonly string[];
  readonly jsonPathContainsIds: readonly string[];
  readonly jsonNestedExactUnicodeIds: readonly string[];
  readonly jsonArrayContainsIds: readonly string[];
  readonly jsonDbNullIds: readonly string[];
  readonly jsonJsonNullIds: readonly string[];
  readonly rbacEntryProjection: readonly {
    readonly id: string;
    readonly canReadSecret: boolean;
  }[];
  readonly rbacOrgWithReadableNotesIds: readonly string[];
}

function referenceModel(raw: QueryParityHistory): ParityObservation {
  const h = materializeParityHistory(raw);
  // 1. Aggregate over active === true
  const activeRows = h.entries.filter((e) => e.active);
  const qtys = activeRows
    .map((e) => e.qty)
    .filter((x): x is number => x !== null);
  const amounts = activeRows
    .map((e) => e.amount)
    .filter((x): x is string => x !== null);
  const dates = activeRows
    .map((e) => e.createdAtIso)
    .filter((x): x is string => x !== null)
    .sort(cmpCodepoint);
  const labels = activeRows
    .map((e) => e.label)
    .filter((x): x is string => x !== null)
    .sort(cmpCodepoint);

  const sumQty = qtys.length > 0 ? qtys.reduce((a, b) => a + b, 0) : null;
  const sumCents =
    amounts.length > 0 ? amounts.reduce((a, b) => a + toCents(b), 0n) : null;
  const sortedAmounts = [...amounts].sort((a, b) => {
    const ca = toCents(a);
    const cb = toCents(b);
    return ca < cb ? -1 : ca > cb ? 1 : 0;
  });

  // 2. GroupBy ["category", "active"] with having count._all >= minGroupCount
  const groups = new Map<
    string,
    { category: string | null; active: boolean; rows: SeedEntry[] }
  >();
  for (const row of h.entries) {
    const key = `${row.category ?? "\u0000NULL"}|${row.active}`;
    let g = groups.get(key);
    if (!g) {
      g = { category: row.category, active: row.active, rows: [] };
      groups.set(key, g);
    }
    g.rows.push(row);
  }
  const groupByCategory = [...groups.values()]
    .filter((g) => g.rows.length >= h.minGroupCount)
    .map((g) => {
      const gQtys = g.rows
        .map((r) => r.qty)
        .filter((x): x is number => x !== null);
      return {
        category: g.category,
        active: g.active,
        countAll: g.rows.length,
        sumQty: gQtys.length > 0 ? gQtys.reduce((a, b) => a + b, 0) : null,
      };
    })
    .sort((a, b) => {
      if (b.countAll !== a.countAll) return b.countAll - a.countAll;
      const catCmp = cmpNullable(
        a.category,
        b.category,
        "asc",
        "last",
        cmpCodepoint
      );
      if (catCmp !== 0) return catCmp;
      return Number(a.active) - Number(b.active);
    })
    .slice(0, 4);

  // 3. Cursor pagination walk
  const sortedEntries = [...h.entries].sort((a, b) => {
    let c = 0;
    if (h.cursorField === "qty") {
      c = cmpNullable(
        a.qty,
        b.qty,
        h.cursorDir,
        h.cursorNulls,
        (x, y) => x - y
      );
    } else if (h.cursorField === "amount") {
      c = cmpNullable(
        a.amount,
        b.amount,
        h.cursorDir,
        h.cursorNulls,
        (x, y) => {
          const cx = toCents(x);
          const cy = toCents(y);
          return cx < cy ? -1 : cx > cy ? 1 : 0;
        }
      );
    } else if (h.cursorField === "label") {
      c = cmpNullable(
        a.label,
        b.label,
        h.cursorDir,
        h.cursorNulls,
        cmpCodepoint
      );
    } else {
      c = cmpNullable(
        a.createdAtIso,
        b.createdAtIso,
        h.cursorDir,
        h.cursorNulls,
        cmpCodepoint
      );
    }
    return c !== 0 ? c : cmpCodepoint(a.id, b.id);
  });

  const anchorId = h.entries[h.cursorAnchorIdx % h.entries.length]!.id;
  const anchorPos = sortedEntries.findIndex((e) => e.id === anchorId);
  let cursorSlice: SeedEntry[];
  if (h.cursorTake >= 0) {
    const start = anchorPos + h.cursorSkip;
    cursorSlice = sortedEntries.slice(start, start + h.cursorTake);
  } else {
    // Negative take walks backward from cursor (inclusive when skip=0) and
    // preserves the query's requested orderBy order.
    const endExclusive = anchorPos + 1 - h.cursorSkip;
    const start = Math.max(0, endExclusive + h.cursorTake);
    cursorSlice =
      endExclusive <= 0 ? [] : sortedEntries.slice(start, endExclusive);
  }

  // 4. Distinct on ["category"] ordered by category asc (nulls last), id asc + skip without take
  const seenCats = new Set<string | null>();
  const distinctAll: SeedEntry[] = [];
  const byCatThenId = [...h.entries].sort((a, b) => {
    const c = cmpNullable(a.category, b.category, "asc", "last", cmpCodepoint);
    return c !== 0 ? c : cmpCodepoint(a.id, b.id);
  });
  for (const row of byCatThenId) {
    if (!seenCats.has(row.category)) {
      seenCats.add(row.category);
      distinctAll.push(row);
    }
  }
  const distinctSkipIds = distinctAll.slice(h.distinctSkip).map((r) => r.id);

  // 5. 3-level relational quantifiers
  const notesByEntry = new Map<string, SeedNote[]>();
  for (const n of h.notes) {
    const list = notesByEntry.get(n.entryId) ?? [];
    list.push(n);
    notesByEntry.set(n.entryId, list);
  }
  const entriesByOrg = new Map<string, SeedEntry[]>();
  for (const e of h.entries) {
    if (e.orgId === null) continue;
    const list = entriesByOrg.get(e.orgId) ?? [];
    list.push(e);
    entriesByOrg.set(e.orgId, list);
  }
  // Orgs where SOME entry is active AND EVERY note on that entry is non-urgent
  const relSomeEveryNoneOrgIds = h.orgs
    .filter((o) => {
      const es = entriesByOrg.get(o.id) ?? [];
      return es.some((e) => {
        if (!e.active) return false;
        const ns = notesByEntry.get(e.id) ?? [];
        return ns.every((n) => !n.urgent);
      });
    })
    .map((o) => o.id)
    .sort(cmpCodepoint);

  // Entries where NOT (qty > 0) -> in 3-valued SQL logic, qty === null yields UNKNOWN -> excluded!
  // Plus OR org is null.
  const relNot3ValuedEntryIds = h.entries
    .filter((e) => (e.qty !== null && !(e.qty > 0)) || e.orgId === null)
    .map((e) => e.id)
    .sort(cmpCodepoint);

  // 6. JSON path filters
  const jsonPathContainsIds = h.entries
    .filter(
      (e) =>
        e.meta !== null &&
        e.meta !== "JSON_NULL" &&
        e.meta.tag.includes(h.jsonNeedle)
    )
    .map((e) => e.id)
    .sort(cmpCodepoint);

  const jsonNestedExactUnicodeIds = h.entries
    .filter(
      (e) =>
        e.meta !== null &&
        e.meta !== "JSON_NULL" &&
        e.meta.nested.label === "Éclair"
    )
    .map((e) => e.id)
    .sort(cmpCodepoint);

  const jsonArrayContainsIds = h.entries
    .filter(
      (e) =>
        e.meta !== null &&
        e.meta !== "JSON_NULL" &&
        e.meta.items.includes(h.jsonArrayNeedle)
    )
    .map((e) => e.id)
    .sort(cmpCodepoint);

  const jsonDbNullIds = h.entries
    .filter((e) => e.meta === null)
    .map((e) => e.id)
    .sort(cmpCodepoint);

  const jsonJsonNullIds = h.entries
    .filter((e) => e.meta === "JSON_NULL")
    .map((e) => e.id)
    .sort(cmpCodepoint);

  // 7. RBAC multi-tenant projection + anti-leakage relational probe
  // Note: `actions: { read: [], readSecret: ["read"] }` means `readSecret`
  // implies `read` (within the mandatory `orgId === actor.orgId` tenant).
  const canReadSecret = (e: SeedEntry): boolean =>
    e.orgId === h.actorOrgId &&
    (h.actorRole === "admin" || e.ownerId === h.actorId);
  const canReadEntry = (e: SeedEntry): boolean => {
    if (e.orgId !== h.actorOrgId) return false;
    if (canReadSecret(e)) return true;
    if (h.actorRole === "admin") return true;
    if (e.visibility === "public") return true;
    if (h.actorRole === "member") {
      return e.visibility === "team" || e.ownerId === h.actorId;
    }
    return false;
  };
  const canReadNote = (n: SeedNote): boolean => {
    if (n.orgId !== h.actorOrgId) return false;
    return h.actorRole === "admin" || !n.urgent;
  };

  const rbacEntryProjection = h.entries
    .filter(canReadEntry)
    .sort((a, b) => cmpCodepoint(a.id, b.id))
    .map((e) => ({ id: e.id, canReadSecret: canReadSecret(e) }));

  // Orgs that have at least one readable entry that has at least one readable note
  const rbacOrgWithReadableNotesIds = h.orgs
    .filter((o) => {
      const es = (entriesByOrg.get(o.id) ?? []).filter(canReadEntry);
      return es.some((e) => (notesByEntry.get(e.id) ?? []).some(canReadNote));
    })
    .map((o) => o.id)
    .sort(cmpCodepoint);

  return {
    aggregateActive: {
      countAll: activeRows.length,
      countQty: qtys.length,
      sumQty,
      avgQty: roundAvg(sumQty ?? 0, qtys.length),
      minQty: qtys.length > 0 ? Math.min(...qtys) : null,
      maxQty: qtys.length > 0 ? Math.max(...qtys) : null,
      sumAmount: sumCents !== null ? formatCents(sumCents) : null,
      minAmount: sortedAmounts[0] ?? null,
      maxAmount: sortedAmounts.at(-1) ?? null,
      minDate: dates[0] ?? null,
      maxDate: dates.at(-1) ?? null,
      minLabel: labels[0] ?? null,
      maxLabel: labels.at(-1) ?? null,
    },
    aggregateEmpty: {
      countAll: 0,
      sumQty: null,
      sumAmount: null,
    },
    groupByCategory,
    cursorIds: cursorSlice.map((r) => r.id),
    distinctSkipIds,
    relSomeEveryNoneOrgIds,
    relNot3ValuedEntryIds,
    jsonPathContainsIds,
    jsonNestedExactUnicodeIds,
    jsonArrayContainsIds,
    jsonDbNullIds,
    jsonJsonNullIds,
    rbacEntryProjection,
    rbacOrgWithReadableNotesIds,
  };
}

async function seedAndRunParity(
  client: ParityClient,
  raw: QueryParityHistory
): Promise<ParityObservation> {
  const h = materializeParityHistory(raw);
  // Wipe child-to-parent so FK constraints stay happy
  await client.note.deleteMany();
  await client.entry.deleteMany();
  await client.org.deleteMany();

  for (const o of h.orgs) {
    await client.org.create({
      data: { id: o.id, name: o.name, region: o.region },
    });
  }
  for (const e of h.entries) {
    await client.entry.create({
      data: {
        id: e.id,
        orgId: e.orgId,
        category: e.category,
        active: e.active,
        visibility: e.visibility,
        ownerId: e.ownerId,
        secret: e.secret,
        qty: e.qty,
        amount: e.amount,
        label: e.label,
        createdAt: e.createdAtIso ? new Date(e.createdAtIso) : null,
        meta:
          e.meta === null
            ? DbNull
            : e.meta === "JSON_NULL"
              ? JsonNull
              : {
                  tag: e.meta.tag,
                  count: e.meta.count,
                  nested: { label: e.meta.nested.label },
                  items: [...e.meta.items],
                },
      },
    });
  }
  for (const n of h.notes) {
    await client.note.create({
      data: {
        id: n.id,
        entryId: n.entryId,
        orgId: n.orgId,
        text: n.text,
        urgent: n.urgent,
      },
    });
  }

  // 1. Aggregate active & empty
  const agg = await client.entry.aggregate({
    where: { active: true },
    _count: { _all: true, qty: true },
    _sum: { qty: true, amount: true },
    _avg: { qty: true },
    _min: { qty: true, amount: true, createdAt: true, label: true },
    _max: { qty: true, amount: true, createdAt: true, label: true },
  });
  const aggEmpty = await client.entry.aggregate({
    where: { id: "__no_such_row__" },
    _count: { _all: true },
    _sum: { qty: true, amount: true },
  });

  // 2. GroupBy + having + aggregate orderBy + take
  const grouped = await client.entry.groupBy({
    by: ["category", "active"],
    _count: { _all: true },
    _sum: { qty: true },
    having: { id: { _count: { gte: h.minGroupCount } } },
    orderBy: [
      { _count: { id: "desc" } },
      { category: { sort: "asc", nulls: "last" } },
      { active: "asc" },
    ],
    take: 4,
  });

  // 3. Cursor walk with nulls: first | last
  const anchorId = h.entries[h.cursorAnchorIdx % h.entries.length]!.id;
  const cursorOrderBy = [
    { [h.cursorField]: { sort: h.cursorDir, nulls: h.cursorNulls } },
    { id: "asc" as const },
  ];
  const cursorRows = await client.entry.findMany({
    select: { id: true },
    orderBy: cursorOrderBy as never,
    cursor: { id: anchorId },
    skip: h.cursorSkip,
    take: h.cursorTake,
  });

  // 4. Distinct + orderBy + skip without take
  const distinctRows = await client.entry.findMany({
    select: { id: true },
    distinct: ["category"],
    orderBy: [{ category: { sort: "asc", nulls: "last" } }, { id: "asc" }],
    skip: h.distinctSkip,
  });

  // 5. 3-level relational filters & 3-valued NOT
  const relOrgs = await client.org.findMany({
    select: { id: true },
    where: {
      entries: {
        some: {
          active: true,
          notes: {
            every: { urgent: false },
          },
        },
      },
    },
    orderBy: { id: "asc" },
  });

  const relNotEntries = await client.entry.findMany({
    select: { id: true },
    where: {
      OR: [{ NOT: { qty: { gt: 0 } } }, { org: { is: null } }],
    },
    orderBy: { id: "asc" },
  });

  // 6. JSON path filters & DbNull / JsonNull
  const jsonContains = await client.entry.findMany({
    select: { id: true },
    where: { meta: { path: ["tag"], string_contains: h.jsonNeedle } },
    orderBy: { id: "asc" },
  });
  const jsonNestedExactUnicode = await client.entry.findMany({
    select: { id: true },
    where: { meta: { path: ["nested", "label"], equals: "Éclair" } },
    orderBy: { id: "asc" },
  });
  const jsonArray = await client.entry.findMany({
    select: { id: true },
    where: { meta: { path: ["items"], array_contains: [h.jsonArrayNeedle] } },
    orderBy: { id: "asc" },
  });
  const jsonDbNull = await client.entry.findMany({
    select: { id: true },
    where: { meta: { equals: DbNull } },
    orderBy: { id: "asc" },
  });
  const jsonJsonNull = await client.entry.findMany({
    select: { id: true },
    where: { meta: { equals: JsonNull } },
    orderBy: { id: "asc" },
  });

  // 7. Multi-tenant RBAC permissions + $access + anti-leakage relational probe
  const governed = client.$extends(dockerPolicy);
  const scoped = governed.$as({
    id: h.actorId,
    orgId: h.actorOrgId,
    role: h.actorRole,
  });
  const rbacEntries = await scoped.entry.findMany({
    select: { id: true, $access: ["read", "readSecret"] },
    orderBy: { id: "asc" },
  });
  const rbacOrgs = await scoped.org.findMany({
    select: { id: true },
    where: {
      entries: {
        some: {
          notes: { some: {} },
        },
      },
    },
    orderBy: { id: "asc" },
  });

  return {
    aggregateActive: {
      countAll: agg._count._all,
      countQty: agg._count.qty,
      sumQty: agg._sum.qty,
      avgQty: normalizeAvgOut(agg._avg.qty),
      minQty: agg._min.qty,
      maxQty: agg._max.qty,
      sumAmount: normalizeDecimalOut(agg._sum.amount),
      minAmount: normalizeDecimalOut(agg._min.amount),
      maxAmount: normalizeDecimalOut(agg._max.amount),
      minDate: agg._min.createdAt ? agg._min.createdAt.toISOString() : null,
      maxDate: agg._max.createdAt ? agg._max.createdAt.toISOString() : null,
      minLabel: agg._min.label,
      maxLabel: agg._max.label,
    },
    aggregateEmpty: {
      countAll: aggEmpty._count._all,
      sumQty: aggEmpty._sum.qty,
      sumAmount: normalizeDecimalOut(aggEmpty._sum.amount),
    },
    groupByCategory: grouped.map((g) => ({
      category: g.category,
      active: g.active,
      countAll: g._count._all,
      sumQty: g._sum.qty,
    })),
    cursorIds: cursorRows.map((r) => r.id),
    distinctSkipIds: distinctRows.map((r) => r.id),
    relSomeEveryNoneOrgIds: relOrgs.map((r) => r.id),
    relNot3ValuedEntryIds: relNotEntries.map((r) => r.id),
    jsonPathContainsIds: jsonContains.map((r) => r.id),
    jsonNestedExactUnicodeIds: jsonNestedExactUnicode.map((r) => r.id),
    jsonArrayContainsIds: jsonArray.map((r) => r.id),
    jsonDbNullIds: jsonDbNull.map((r) => r.id),
    jsonJsonNullIds: jsonJsonNull.map((r) => r.id),
    rbacEntryProjection: rbacEntries.map((r) => ({
      id: r.id,
      canReadSecret: Boolean(r.$access.readSecret),
    })),
    rbacOrgWithReadableNotesIds: rbacOrgs.map((r) => r.id),
  };
}

// =============================================================================
// 2. Rich Schema Roundtrip & Dirty Legacy DDL Introspection (PG + MySQL 8)
// =============================================================================

type ScalarKind =
  | "string"
  | "int"
  | "boolean"
  | "decimal"
  | "dateTime"
  | "json";

interface ColSpec {
  readonly kind: ScalarKind;
  readonly nullable: boolean;
}

interface DockerSchemaSpec {
  readonly compositeParentPk: boolean;
  readonly fkOnDelete: "cascade" | "setNull" | "restrict";
  readonly withUniquePair: boolean;
  readonly withCompositeIndex: boolean;
  readonly withEnumField: boolean;
  readonly withJunction: boolean;
  readonly parentCols: readonly ColSpec[];
  readonly childCols: readonly ColSpec[];
}

const colSpecArb: fc.Arbitrary<ColSpec> = fc.record({
  kind: fc.constantFrom(
    "string",
    "int",
    "boolean",
    "decimal",
    "dateTime",
    "json"
  ),
  nullable: fc.boolean(),
});

const dockerSchemaSpecArb: fc.Arbitrary<DockerSchemaSpec> = fc.record({
  compositeParentPk: fc.boolean(),
  fkOnDelete: fc.constantFrom("cascade", "setNull", "restrict"),
  withUniquePair: fc.boolean(),
  withCompositeIndex: fc.boolean(),
  withEnumField: fc.boolean(),
  withJunction: fc.boolean(),
  parentCols: fc.array(colSpecArb, { minLength: 1, maxLength: 3 }),
  childCols: fc.array(colSpecArb, { minLength: 1, maxLength: 2 }),
});

function buildScalar(spec: ColSpec) {
  let field: ReturnType<
    | typeof s.string
    | typeof s.int
    | typeof s.boolean
    | typeof s.decimal
    | typeof s.dateTime
    | typeof s.json
  >;
  switch (spec.kind) {
    case "string":
      field = s.string();
      break;
    case "int":
      field = s.int();
      break;
    case "boolean":
      field = s.boolean();
      break;
    case "decimal":
      field = s.decimal({ precision: 10, scale: 2 });
      break;
    case "dateTime":
      field = s.dateTime();
      break;
    case "json":
      field = s.json();
      break;
    default: {
      const exhaustive: never = spec.kind;
      throw new Error(`Unknown kind: ${String(exhaustive)}`);
    }
  }
  return spec.nullable ? field.nullable() : field;
}

function materializeDockerSchema(spec: DockerSchemaSpec): Schema {
  const parentShape: ModelShape = {};
  if (spec.compositeParentPk) {
    parentShape.tenantId = s.string();
    parentShape.code = s.string();
  } else {
    parentShape.id = s.string().id();
  }
  parentShape.ukA = s.string();
  parentShape.ukB = s.int();
  if (spec.withEnumField) {
    parentShape.status = s
      .enum(["draft", "active", "archived"])
      .default("draft");
  }
  for (let i = 0; i < spec.parentCols.length; i += 1) {
    parentShape[`pcol_${i}`] = buildScalar(spec.parentCols[i]!);
  }

  const childShape: ModelShape = {
    id: s.string().id(),
  };
  const fkNullable = spec.fkOnDelete === "setNull";
  if (spec.compositeParentPk) {
    childShape.parentTenantId = fkNullable ? s.string().nullable() : s.string();
    childShape.parentCode = fkNullable ? s.string().nullable() : s.string();
  } else {
    childShape.parentId = fkNullable ? s.string().nullable() : s.string();
  }
  for (let i = 0; i < spec.childCols.length; i += 1) {
    childShape[`ccol_${i}`] = buildScalar(spec.childCols[i]!);
  }

  let parentModel: AnyModel;
  let childModel: AnyModel;
  let tagModel: AnyModel | undefined;

  parentShape.children = s.toMany(() => childModel);
  if (spec.withJunction) {
    parentShape.tags = s.toMany(() => tagModel!);
  }

  if (spec.compositeParentPk) {
    childShape.parent = s
      .toOne(() => parentModel)
      .fields("parentTenantId", "parentCode")
      .references("tenantId", "code")
      .onDelete(spec.fkOnDelete);
  } else {
    childShape.parent = s
      .toOne(() => parentModel)
      .fields("parentId")
      .references("id")
      .onDelete(spec.fkOnDelete);
  }

  let builtParent: AnyModel = s.model(parentShape);
  if (spec.compositeParentPk) {
    builtParent = Reflect.apply(builtParent.id, builtParent, [
      ["tenantId", "code"],
    ]) as AnyModel;
  }
  if (spec.withUniquePair) {
    builtParent = Reflect.apply(builtParent.unique, builtParent, [
      ["ukA", "ukB"],
    ]) as AnyModel;
  }
  if (spec.withCompositeIndex) {
    builtParent = Reflect.apply(builtParent.index, builtParent, [
      ["ukB", "ukA"],
    ]) as AnyModel;
  }
  parentModel = builtParent;
  childModel = s.model(childShape);

  if (spec.withJunction) {
    tagModel = s.model({
      id: s.string().id(),
      name: s.string().unique(),
      parents: s.toMany(() => parentModel),
    });
    return { parent: parentModel, child: childModel, tag: tagModel };
  }
  return { parent: parentModel, child: childModel };
}

interface RoundtripCheckResult {
  readonly doc1DriftCount: number;
  readonly doc1CanonicalIdempotent: boolean;
  readonly doc2DriftCount: number;
  readonly doc1EqualsDoc2: boolean;
  readonly db2DryRunOutcome: string;
  readonly db2DryRunOpsCount: number;
}

const EXPECTED_ROUNDTRIP: RoundtripCheckResult = {
  doc1DriftCount: 0,
  doc1CanonicalIdempotent: true,
  doc2DriftCount: 0,
  doc1EqualsDoc2: true,
  db2DryRunOutcome: "noop",
  db2DryRunOpsCount: 0,
};

async function runSchemaRoundtripOnPair(
  spec: DockerSchemaSpec,
  d1: PgDriver | MySQL2Driver,
  d2: PgDriver | MySQL2Driver
): Promise<RoundtripCheckResult> {
  const schemaA = materializeDockerSchema(spec);
  const clientA = createClient({ schema: schemaA, driver: d1 });
  await push(clientA);

  const pull1 = await introspectSchema({ driver: d1 });
  const doc1DriftCount = pull1.warnings.filter(
    (w) => w.kind === "drift"
  ).length;

  const schemaB = parseSchema(pull1.document, { validate: true });
  const reserialized = serializeSchema(schemaB);
  const doc1CanonicalIdempotent =
    JSON.stringify(reserialized) === JSON.stringify(pull1.document);

  const clientB = createClient({ schema: schemaB, driver: d2 });
  await push(clientB);

  const pull2 = await introspectSchema({ driver: d2 });
  const doc2DriftCount = pull2.warnings.filter(
    (w) => w.kind === "drift"
  ).length;
  const doc1EqualsDoc2 =
    JSON.stringify(pull1.document) === JSON.stringify(pull2.document);

  const dryRun = await createMigrationClient(clientB).push({ dryRun: true });
  return {
    doc1DriftCount,
    doc1CanonicalIdempotent,
    doc2DriftCount,
    doc1EqualsDoc2,
    db2DryRunOutcome: dryRun.outcome,
    db2DryRunOpsCount: dryRun.operations.length,
  };
}

function legacyHazards(full: Awaited<ReturnType<typeof introspectSchema>>) {
  const relevant = full.warnings.filter(
    (w) => w.table === "legacy_orders" && w.kind === "unstated"
  );
  return {
    skippedNoPk: full.skipped.some(
      (o) => o.kind === "table" && o.name === "legacy_no_pk"
    ),
    trigger: relevant.some((w) => w.message.toLowerCase().includes("trigger")),
    collation: relevant.some(
      (w) =>
        w.message.toLowerCase().includes("collation") &&
        w.message.includes("label")
    ),
  };
}

const legacyRows = [
  { id: 1, label: "legacy-a" },
  { id: 2, label: "Éclair" },
];
const expectedHazards = { skippedNoPk: true, trigger: true, collation: true };
const EXPECTED_LEGACY_REPORT = {
  pgHazards: expectedHazards,
  pgCheck: true,
  pgPartialIndex: true,
  pgParsedAndReadRows: legacyRows,
  pgLightParsed: true,
  mysqlHazards: expectedHazards,
  mysqlParsedAndReadRows: legacyRows,
  mysqlLightParsed: true,
};

// =============================================================================
// Oracle Properties
// =============================================================================

describeDocker("Docker Oracles — Real PostgreSQL 16 vs MySQL 8.4", () => {
  oracleProperty<QueryParityHistory, ParityObservation>({
    id: "viborm.docker.pg-mysql-query-parity",
    law: {
      statement:
        "Real PostgreSQL 16 (PgDriver) and real MySQL 8.4 (MySQL2Driver) agree identically with each other and with an independent pure JS reference model across Decimal(12,2), DateTime(ms), Unicode strings, JSON path/array/DbNull/JsonNull filters, aggregate, groupBy/having/orderBy, forward/backward cursor + nulls first/last, distinct + skip, 3-level relational quantifiers, and multi-tenant RBAC permissions.",
      authority:
        "docs/content/docs/client/pagination.mdx — Cursor queries are deterministic, Bi-directional Cursor, distinct; docs/content/docs/client/(read)/aggregate.mdx — Functions; docs/content/docs/client/(read)/group-by.mdx — With filtering, Options; docs/content/docs/client/filtering/json.mdx — The two nulls, Array Operations; docs/content/docs/client/filtering/relations-to-many.mdx — some, every, none; docs/content/docs/extensions/permissions.mdx — Reads, in detail, The formula; src/query-engine/AGENTS.md — DateTime semantics, Fixed-decimal semantics",
      limits:
        "Differential checks use generated values and explicit ordering. Arbitrary collations and numeric ranges are outside this comparison. Requires live PostgreSQL 16 and MySQL 8.4 servers via PG_TEST_CONNECTION_STRING and MYSQL_TEST_CONNECTION_STRING.",
    },
    owns: [
      "src/adapters/databases/mysql/mysql-adapter.ts",
      "src/adapters/databases/postgres/postgres-adapter.ts",
      "src/query-engine/raptor3/shared/sql-queries.ts",
      "src/permissions/compile.ts",
    ],
    histories: {
      fixed: [
        {
          name: "tricky-decimals-unicode-json-nulls-and-rbac",
          history: {
            entries: [
              {
                orgId: "o1",
                category: "rnd",
                active: true,
                visibility: "public",
                ownerId: "u1",
                qty: -10,
                amount: "-999999999.99",
                label: "alpha",
                createdAtIso: "1970-01-01T00:00:00.000Z",
                meta: {
                  tag: "100%_exact",
                  count: 1,
                  nested: { label: "Éclair" },
                  items: ["Éclair", "100%_tag"],
                },
              },
              {
                orgId: "o1",
                category: "rnd",
                active: true,
                visibility: "team",
                ownerId: "u2",
                qty: 0,
                amount: "0.00",
                label: "beta",
                createdAtIso: "2000-02-29T23:59:59.999Z",
                meta: "JSON_NULL",
              },
              {
                orgId: "o1",
                category: null,
                active: false,
                visibility: "private",
                ownerId: "u1",
                qty: null,
                amount: null,
                label: null,
                createdAtIso: null,
                meta: null,
              },
              {
                orgId: "o2",
                category: "ops",
                active: true,
                visibility: "public",
                ownerId: "u2",
                qty: 25,
                amount: "999999999.99",
                label: "100%_raw\\path",
                createdAtIso: "2038-01-19T03:14:07.001Z",
                meta: {
                  tag: "back\\slash",
                  count: 7,
                  nested: { label: "100%_raw\\x" },
                  items: ["alpha"],
                },
              },
              {
                orgId: null,
                category: "ops",
                active: true,
                visibility: "public",
                ownerId: "u1",
                qty: 5,
                amount: "-0.01",
                label: "omega",
                createdAtIso: "2025-07-04T12:34:56.789Z",
                meta: {
                  tag: "under_score",
                  count: 0,
                  nested: { label: "café" },
                  items: [],
                },
              },
            ],
            notes: [
              { entryIdx: 0, text: "café", urgent: false },
              { entryIdx: 1, text: "urgent-note", urgent: true },
              { entryIdx: 3, text: "100%_ok", urgent: false },
            ],
            cursorField: "amount",
            cursorDir: "desc",
            cursorNulls: "first",
            cursorTake: -2,
            cursorSkip: 1,
            cursorAnchorIdx: 2,
            distinctSkip: 1,
            jsonNeedle: "%_",
            jsonArrayNeedle: "100%_tag",
            minGroupCount: 1,
            actorRole: "member",
            actorId: "u1",
            actorOrgId: "o1",
          },
        },
      ],
      arbitrary: queryParityHistoryArb,
      fixedSeeds: [20_261_208],
      runs: 8,
      bases: 2,
      states: [
        "backwardCursorWithNulls",
        "jsonDbNullAndJsonNull",
        "multiTenantRbacScoped",
        "decimalAndUnicodeParity",
      ],
      constructed: [
        {
          name: "backward-cursor-json-nulls-unicode-and-rbac",
          enters: [
            "backwardCursorWithNulls",
            "jsonDbNullAndJsonNull",
            "multiTenantRbacScoped",
            "decimalAndUnicodeParity",
          ],
          build: () => ({
            entries: [
              {
                orgId: "o1",
                category: "rnd",
                active: true,
                visibility: "public",
                ownerId: "u1",
                qty: -10,
                amount: "-999999999.99",
                label: "alpha",
                createdAtIso: "1970-01-01T00:00:00.000Z",
                meta: {
                  tag: "100%_exact",
                  count: 1,
                  nested: { label: "Éclair" },
                  items: ["Éclair", "100%_tag"],
                },
              },
              {
                orgId: "o1",
                category: "rnd",
                active: true,
                visibility: "team",
                ownerId: "u2",
                qty: 0,
                amount: "0.00",
                label: "beta",
                createdAtIso: "2000-02-29T23:59:59.999Z",
                meta: "JSON_NULL",
              },
              {
                orgId: "o1",
                category: null,
                active: false,
                visibility: "private",
                ownerId: "u1",
                qty: null,
                amount: null,
                label: null,
                createdAtIso: null,
                meta: null,
              },
              {
                orgId: "o2",
                category: "ops",
                active: true,
                visibility: "public",
                ownerId: "u2",
                qty: 25,
                amount: "999999999.99",
                label: "100%_raw\\path",
                createdAtIso: "2038-01-19T03:14:07.001Z",
                meta: {
                  tag: "back\\slash",
                  count: 7,
                  nested: { label: "100%_raw\\x" },
                  items: ["alpha"],
                },
              },
            ],
            notes: [
              { entryIdx: 0, text: "café", urgent: false },
              { entryIdx: 1, text: "urgent-note", urgent: true },
            ],
            cursorField: "amount",
            cursorDir: "desc",
            cursorNulls: "first",
            cursorTake: -2,
            cursorSkip: 1,
            cursorAnchorIdx: 2,
            distinctSkip: 1,
            jsonNeedle: "%_",
            jsonArrayNeedle: "100%_tag",
            minGroupCount: 1,
            actorRole: "member",
            actorId: "u1",
            actorOrgId: "o1",
          }),
        },
      ],
    },
    model: referenceModel,
    driver: async (history, observe) => {
      try {
        const env = await ensureParityEnv();
        const pgResult = await seedAndRunParity(env.pgClient, history);
        const mysqlResult = await seedAndRunParity(env.mysqlClient, history);
        observe("postgresql", pgResult);
        observe("mysql8", mysqlResult);
      } catch (err) {
        observe("error", {
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
    check: (_history, observations, expected) => {
      for (const obs of observations) {
        if (obs.checkpoint === "error") {
          return violation(
            "docker-query-error",
            `Live Docker query threw: ${JSON.stringify(obs.value)}`,
            "Live PG & MySQL queries must succeed without error"
          );
        }
        const diff = differs(
          obs.checkpoint,
          `${obs.checkpoint} must match pure JS reference model`,
          obs.value,
          expected
        );
        if (diff) return diff;
      }
      return pass;
    },
    reached: (history, obs) => {
      const pg = obs.find((o) => o.checkpoint === "postgresql")?.value as
        | ParityObservation
        | undefined;
      const my = obs.find((o) => o.checkpoint === "mysql8")?.value as
        | ParityObservation
        | undefined;
      if (!(pg && my) || obs.some((o) => o.checkpoint === "error")) return [];
      const hit: string[] = [];
      if (
        history.cursorTake < 0 &&
        history.entries.some((e) => e.amount === null || e.qty === null)
      ) {
        hit.push("backwardCursorWithNulls");
      }
      if (
        history.entries.some((e) => e.meta === null) &&
        history.entries.some((e) => e.meta === "JSON_NULL")
      ) {
        hit.push("jsonDbNullAndJsonNull");
      }
      if (history.actorRole === "member") {
        hit.push("multiTenantRbacScoped");
      }
      if (
        history.entries.some((e) => e.amount !== null) &&
        history.notes.some((n) => n.text.includes("é"))
      ) {
        hit.push("decimalAndUnicodeParity");
      }
      return hit;
    },
    calibrations: [
      {
        name: "catches-mysql-decimal-or-json-divergence",
        law: "mysql8 must match pure JS reference model",
        history: { fixed: "tricky-decimals-unicode-json-nulls-and-rbac" },
        corrupt: (obs) =>
          obs.map((o) =>
            o.checkpoint === "mysql8"
              ? {
                  ...o,
                  value: {
                    ...(o.value as ParityObservation),
                    jsonDbNullIds: ["corrupted"],
                  },
                }
              : o
          ),
      },
    ],
  });

  oracleProperty<DockerSchemaSpec, RoundtripCheckResult>({
    id: "viborm.docker.pg-mysql-migrations-roundtrip",
    law: {
      statement:
        "For any rich generated schema (scalars, nullables, composite PK/FK/uniques/indexes, referential actions, native enums, M:N junction), pushV1 -> introspectSchema -> parseSchema({ validate: true }) -> pushV1 (DB2) -> introspectSchema (DB2) yields 0 drift, canonical JSON idempotence, identical documents, and noop dryRun on BOTH real PostgreSQL 16 and real MySQL 8.4.",
      authority:
        "docs/content/docs/schema/introspect.mdx — What it returns, Names, PostgreSQL, MySQL; docs/content/docs/schema/json.mdx — The canonical form",
      limits:
        "Drift-free push is conditional on a representable catalog. Identical documents across fresh databases are a differential check within each dialect. Requires live PostgreSQL 16 and MySQL 8.4 servers via PG_TEST_CONNECTION_STRING and MYSQL_TEST_CONNECTION_STRING.",
    },
    owns: [
      "src/migrations/drivers/postgres/index.ts",
      "src/migrations/drivers/mysql/index.ts",
      "src/migrations/introspect/index.ts",
    ],
    histories: {
      fixed: [
        {
          name: "composite-pk-fk-setnull-enum-junction",
          history: {
            compositeParentPk: true,
            fkOnDelete: "setNull",
            withUniquePair: true,
            withCompositeIndex: true,
            withEnumField: true,
            withJunction: true,
            parentCols: [
              { kind: "decimal", nullable: false },
              { kind: "json", nullable: true },
            ],
            childCols: [
              { kind: "dateTime", nullable: true },
              { kind: "boolean", nullable: false },
            ],
          },
        },
        {
          name: "simple-pk-fk-cascade-all-scalars",
          history: {
            compositeParentPk: false,
            fkOnDelete: "cascade",
            withUniquePair: true,
            withCompositeIndex: true,
            withEnumField: true,
            withJunction: false,
            parentCols: [
              { kind: "string", nullable: false },
              { kind: "int", nullable: true },
            ],
            childCols: [{ kind: "decimal", nullable: true }],
          },
        },
      ],
      arbitrary: dockerSchemaSpecArb,
      fixedSeeds: [20_261_208],
      runs: 5,
      bases: 2,
      states: [
        "compositePkSetNullAndJunction",
        "simplePkCascadeWithEnumAndUnique",
      ],
      constructed: [
        {
          name: "composite-pk-setnull-and-junction",
          enters: ["compositePkSetNullAndJunction"],
          build: () => ({
            compositeParentPk: true,
            fkOnDelete: "setNull",
            withUniquePair: true,
            withCompositeIndex: true,
            withEnumField: true,
            withJunction: true,
            parentCols: [
              { kind: "decimal", nullable: false },
              { kind: "json", nullable: true },
            ],
            childCols: [
              { kind: "dateTime", nullable: true },
              { kind: "boolean", nullable: false },
            ],
          }),
        },
        {
          name: "simple-pk-cascade-enum-and-unique",
          enters: ["simplePkCascadeWithEnumAndUnique"],
          build: () => ({
            compositeParentPk: false,
            fkOnDelete: "cascade",
            withUniquePair: true,
            withCompositeIndex: true,
            withEnumField: true,
            withJunction: false,
            parentCols: [
              { kind: "string", nullable: false },
              { kind: "int", nullable: true },
            ],
            childCols: [{ kind: "decimal", nullable: true }],
          }),
        },
      ],
    },
    model: () => EXPECTED_ROUNDTRIP,
    driver: async (spec, observe) => {
      try {
        const pgReport = await withIsolatedPgNamespace(
          (pg1) =>
            withIsolatedPgNamespace(
              (pg2) => runSchemaRoundtripOnPair(spec, pg1.driver, pg2.driver),
              { prefix: "od_rt2" }
            ),
          { prefix: "od_rt1" }
        );
        observe("postgresql", pgReport);

        const mysqlReport = await withIsolatedMysqlDatabase(
          (my1) =>
            withIsolatedMysqlDatabase(
              (my2) => runSchemaRoundtripOnPair(spec, my1.driver, my2.driver),
              { prefix: "od_rt2" }
            ),
          { prefix: "od_rt1" }
        );
        observe("mysql8", mysqlReport);
      } catch (err) {
        observe("error", {
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
    check: (_spec, observations, expected) => {
      for (const obs of observations) {
        if (obs.checkpoint === "error") {
          return violation(
            "docker-roundtrip-error",
            `Live Docker schema roundtrip threw: ${JSON.stringify(obs.value)}`,
            "Live PG & MySQL schema roundtrip must succeed"
          );
        }
        const diff = differs(
          obs.checkpoint,
          `${obs.checkpoint} roundtrip must yield 0 drift and identical canonical JSON`,
          obs.value,
          expected
        );
        if (diff) return diff;
      }
      return pass;
    },
    reached: (spec, obs) => {
      if (
        obs.some((o) => o.checkpoint === "error") ||
        !obs.some((o) => o.checkpoint === "postgresql") ||
        !obs.some((o) => o.checkpoint === "mysql8")
      ) {
        return [];
      }
      const hit: string[] = [];
      if (
        spec.compositeParentPk &&
        spec.fkOnDelete === "setNull" &&
        spec.withJunction
      ) {
        hit.push("compositePkSetNullAndJunction");
      }
      if (
        !spec.compositeParentPk &&
        spec.fkOnDelete === "cascade" &&
        spec.withEnumField &&
        spec.withUniquePair
      ) {
        hit.push("simplePkCascadeWithEnumAndUnique");
      }
      return hit;
    },
    calibrations: [
      {
        name: "catches-drift-warning-on-roundtrip",
        law: "postgresql roundtrip must yield 0 drift and identical canonical JSON",
        history: { fixed: "simple-pk-fk-cascade-all-scalars" },
        corrupt: (obs) =>
          obs.map((o) =>
            o.checkpoint === "postgresql"
              ? {
                  ...o,
                  value: {
                    ...(o.value as RoundtripCheckResult),
                    doc1DriftCount: 1,
                  },
                }
              : o
          ),
      },
    ],
  });

  oracleProperty<"legacy-dirty-ddl", typeof EXPECTED_LEGACY_REPORT>({
    id: "viborm.docker.pg-mysql-legacy-introspect",
    law: {
      statement:
        "Hand-written legacy DDL containing tables without primary keys, non-default collations, CHECK constraints, partial indexes, triggers, VARCHAR(50), and TINYINT(1) never crashes introspectSchema on PostgreSQL 16 or MySQL 8.4; unsupported objects are reported in skipped/warnings and the resulting document parses and reads live rows cleanly.",
      authority:
        "docs/content/docs/schema/introspect.mdx — What it returns, What is skipped, MySQL, A light document",
      limits:
        "Only the selected legacy objects and projected rows are probed. The documented CHECK skip applies to PostgreSQL. Requires live PostgreSQL 16 and MySQL 8.4 servers via PG_TEST_CONNECTION_STRING and MYSQL_TEST_CONNECTION_STRING.",
    },
    owns: [
      "src/migrations/introspect/index.ts",
      "src/migrations/introspect/read.ts",
      "src/migrations/introspect/translate.ts",
    ],
    histories: {
      enumerated: ["legacy-dirty-ddl"] as const,
      states: ["pgAndMysqlLegacyDdlClassifiedAndReadable"],
    },
    label: (c) => c,
    model: () => EXPECTED_LEGACY_REPORT,
    driver: async (_history, observe) => {
      try {
        const pgRes = await withIsolatedPgNamespace(
          async ({ driver, namespace }) => {
            await pgAdminExec(
              PG_DOCKER_URL,
              `
              CREATE TABLE "${namespace}"."legacy_no_pk" (
                note TEXT,
                val INT
              );
              CREATE TABLE "${namespace}"."legacy_orders" (
                id INT PRIMARY KEY,
                label VARCHAR(50) COLLATE "C" NOT NULL,
                amount NUMERIC(10, 2) NOT NULL CONSTRAINT ck_amount_pos CHECK (amount > 0),
                active BOOLEAN NOT NULL DEFAULT true
              );
              CREATE INDEX idx_legacy_active_only
                ON "${namespace}"."legacy_orders" (label)
                WHERE active = true;
              CREATE FUNCTION "${namespace}".touch_noop() RETURNS trigger AS $$
              BEGIN
                RETURN NEW;
              END;
              $$ LANGUAGE plpgsql;
              CREATE TRIGGER trg_legacy_orders_touch
                BEFORE UPDATE ON "${namespace}"."legacy_orders"
                FOR EACH ROW EXECUTE FUNCTION "${namespace}".touch_noop();
              INSERT INTO "${namespace}"."legacy_orders" (id, label, amount, active)
              VALUES (1, 'legacy-a', 10.50, true), (2, 'Éclair', 25.00, false);
              `
            );

            const full = await introspectSchema({ driver });
            const light = await introspectSchema({ driver, light: true });
            const parsedFull = parseSchema(full.document, { validate: true });
            parseSchema(light.document, { validate: true });

            const readClient = createClient({ schema: parsedFull, driver });
            const ordersModel = (
              readClient as unknown as Record<
                string,
                {
                  findMany: (args: {
                    orderBy: { id: "asc" };
                  }) => Promise<{ id: number; label: string }[]>;
                }
              >
            ).legacy_orders;
            const rows = await ordersModel!.findMany({
              orderBy: { id: "asc" },
            });

            return {
              pgHazards: legacyHazards(full),
              pgCheck: full.skipped.some(
                (o) =>
                  o.kind === "check" &&
                  o.table === "legacy_orders" &&
                  o.name === "ck_amount_pos"
              ),
              pgPartialIndex: full.skipped.some(
                (o) =>
                  o.kind === "index" &&
                  o.table === "legacy_orders" &&
                  o.name === "idx_legacy_active_only"
              ),
              pgParsedAndReadRows: rows.map((r) => ({
                id: r.id,
                label: r.label,
              })),
              pgLightParsed: light.document.light === true,
            };
          },
          { prefix: "od_leg" }
        );

        const mysqlRes = await withIsolatedMysqlDatabase(
          async ({ driver, connectionString }) => {
            await mysqlAdminExec(
              connectionString,
              "CREATE TABLE legacy_no_pk (note TEXT, val INT)"
            );
            await mysqlAdminExec(
              connectionString,
              `CREATE TABLE legacy_orders (
                id INT PRIMARY KEY,
                label VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL,
                amount DECIMAL(10, 2) NOT NULL,
                active TINYINT(1) NOT NULL DEFAULT 1,
                CONSTRAINT ck_amount_pos CHECK (amount > 0)
              ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
            );
            await mysqlAdminExec(
              connectionString,
              `CREATE TRIGGER trg_legacy_orders_touch
                BEFORE UPDATE ON legacy_orders
                FOR EACH ROW SET NEW.active = NEW.active`
            );
            await mysqlAdminExec(
              connectionString,
              `INSERT INTO legacy_orders (id, label, amount, active)
               VALUES (1, 'legacy-a', 10.50, 1), (2, 'Éclair', 25.00, 0)`
            );

            const full = await introspectSchema({ driver });
            const light = await introspectSchema({ driver, light: true });
            const parsedFull = parseSchema(full.document, { validate: true });
            parseSchema(light.document, { validate: true });

            const readClient = createClient({ schema: parsedFull, driver });
            const ordersModel = (
              readClient as unknown as Record<
                string,
                {
                  findMany: (args: {
                    orderBy: { id: "asc" };
                  }) => Promise<{ id: number; label: string }[]>;
                }
              >
            ).legacy_orders;
            const rows = await ordersModel!.findMany({
              orderBy: { id: "asc" },
            });

            return {
              mysqlHazards: legacyHazards(full),
              mysqlParsedAndReadRows: rows.map((r) => ({
                id: r.id,
                label: r.label,
              })),
              mysqlLightParsed: light.document.light === true,
            };
          },
          { prefix: "od_leg" }
        );

        observe("legacy-introspect", { ...pgRes, ...mysqlRes });
      } catch (err) {
        observe("error", {
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
    check: (_history, observations, expected) => {
      for (const obs of observations) {
        if (obs.checkpoint === "error") {
          return violation(
            "legacy-introspect-threw",
            `Legacy DDL introspection threw: ${JSON.stringify(obs.value)}`,
            "Legacy DDL introspection must succeed without crashing"
          );
        }
        const diff = differs(
          obs.checkpoint,
          "Legacy DDL introspection must classify hazards and parse cleanly",
          obs.value,
          expected
        );
        if (diff) return diff;
      }
      return pass;
    },
    reached: (_history, obs) => {
      if (
        obs.some((o) => o.checkpoint === "error") ||
        !obs.some((o) => o.checkpoint === "legacy-introspect")
      ) {
        return [];
      }
      return ["pgAndMysqlLegacyDdlClassifiedAndReadable"];
    },
    calibrations: [
      {
        name: "catches-missed-no-pk-skip",
        law: "Legacy DDL introspection must classify hazards and parse cleanly",
        history: { enumerated: "legacy-dirty-ddl" },
        corrupt: (obs) =>
          obs.map((o) =>
            o.checkpoint === "legacy-introspect"
              ? {
                  ...o,
                  value: {
                    ...EXPECTED_LEGACY_REPORT,
                    mysqlHazards: { ...expectedHazards, skippedNoPk: false },
                  },
                }
              : o
          ),
      },
    ],
  });
});
