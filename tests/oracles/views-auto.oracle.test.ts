import {
  createClient,
  type VibORMClient,
  type VibORMConfig,
} from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import { vector } from "@electric-sql/pglite-pgvector";
import {
  ForeignKeyError,
  NotFoundError,
  UniqueConstraintError,
  UnsupportedOperationError,
  ValidationError,
  VibORMErrorCode,
} from "@errors";
import { extension, unit } from "@extensions";
import "@migrations/dialects/postgres";
import "@migrations/dialects/sqlite";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import {
  formatObservedProductionError,
  isObservedProductionError,
  type ObservedProductionError,
  observeProductionError,
  runObserved,
} from "@tests/fixtures/oracle-error-observation";
import {
  closeTestPGlite,
  openTestPGlite,
} from "@tests/fixtures/pglite-lifecycle";
import fc from "fast-check";
import { afterAll, beforeAll, expect, test } from "vitest";

/**
 * Oracle Suite — Auto-Maintained Materialized Views (`.materialized({ refresh: "auto" })`)
 * on PGlite and SQLite3.
 *
 * Zero imports from `src/query-engine`.
 *
 * Laws:
 * 1. After every mutation (`create`, `update` including group-key moves, `upsert`,
 *    `delete`, 1-hop & 2-hop FK `cascade` / `setNull`, and rolled-back savepoints),
 *    reading the auto-maintained filtered & grouped views equals both the live
 *    query on the source table and the pure JS reference model.
 * 2. Calling `$refresh()` changes zero rows of either auto view.
 * 3. A second `push(client, { dryRun: true })` plans 0 operations (DDL + trigger
 *    idempotency).
 */

// =============================================================================
// Schema (Filtered & Grouped Auto Views + Cascade / SetNull Source FKs)
// =============================================================================

const region = s
  .model({
    id: s.string().id(),
    shops: s.toMany(() => shop),
  })
  .map("va_regions");

const shop = s
  .model({
    id: s.string().id(),
    regionId: s.string(),
    region: s
      .toOne(() => region)
      .fields("regionId")
      .references("id")
      .onDelete("cascade"),
    sales: s.toMany(() => sale),
  })
  .map("va_shops");

const customer = s
  .model({
    id: s.string().id(),
    sales: s.toMany(() => sale),
  })
  .map("va_customers");

const sale = s
  .model({
    id: s.string().id(),
    shopId: s.string().map("shop_id"),
    customerId: s.string().nullable(),
    status: s.string(),
    amount: s.int().nullable(),
    memo: s.string().nullable(),
    shop: s
      .toOne(() => shop)
      .fields("shopId")
      .references("id")
      .onDelete("cascade"),
    customer: s
      .toOne(() => customer)
      .fields("customerId")
      .references("id")
      .onDelete("setNull"),
  })
  .map("va_sales");

const paidView = s
  .view(() => sale, {
    where: { status: "paid" },
    select: { id: true, shopId: true, customerId: true, amount: true },
  })
  .materialized({ refresh: "auto" })
  .map("va_paid");

const byShopView = s
  .view(() => sale, {
    where: { status: "paid" },
    by: ["shopId"],
    _count: true,
    _sum: { amount: true },
    _max: { amount: true },
    _min: { amount: true },
  })
  .materialized({ refresh: "auto" })
  .map("va_by_shop");

const schema = { region, shop, customer, sale, paidView, byShopView };
type VaClient = VibORMClient<VibORMConfig<typeof schema>>;

// =============================================================================
// Shared PGlite + SQLite3 Environments (1 PGlite per file, rotated cleanly)
// =============================================================================

interface SharedVaEnv {
  readonly pgClient: VaClient;
  readonly sqClient: VaClient;
  readonly pgSecondPushOps: number;
  readonly sqSecondPushOps: number;
  readonly cleanup: () => Promise<void>;
}

let sharedPg: ReturnType<typeof openTestPGlite> | undefined;
let sharedEnv: Promise<SharedVaEnv> | undefined;
let pgHistoryCount = 0;

async function cleanupSharedEnv(): Promise<void> {
  const env = sharedEnv;
  sharedEnv = undefined;
  if (env) await (await env).cleanup();
}

async function rotatePgIfNeeded(): Promise<void> {
  pgHistoryCount += 1;
  if (pgHistoryCount < 150) return;
  pgHistoryCount = 0;
  await cleanupSharedEnv();
  if (sharedPg !== undefined) {
    const old = sharedPg;
    sharedPg = undefined;
    await closeTestPGlite(old);
  }
}

function ensureVaEnv(): Promise<SharedVaEnv> {
  if (sharedEnv === undefined) {
    sharedEnv = (async () => {
      if (sharedPg === undefined) {
        sharedPg = openTestPGlite({ extensions: { vector } });
      }
      const pg = sharedPg;
      const ns = "va_oracle";
      await pg.exec(`CREATE SCHEMA IF NOT EXISTS "${ns}"`);
      const pgDriver = new PGliteDriver({ client: pg, namespace: ns });
      const pgClient = createClient({ schema, driver: pgDriver });
      await push(pgClient);
      const pgSecond = await push(pgClient, { dryRun: true });

      const sqDriver = new SQLite3Driver();
      const sqClient = createClient({ schema, driver: sqDriver });
      await push(sqClient);
      const sqSecond = await push(sqClient, { dryRun: true });

      return {
        pgClient,
        sqClient,
        pgSecondPushOps: pgSecond.operations.length,
        sqSecondPushOps: sqSecond.operations.length,
        cleanup: async () => {
          await sqClient.$disconnect();
          await pgClient.$disconnect();
          await pg.exec(`DROP SCHEMA IF EXISTS "${ns}" CASCADE`);
        },
      };
    })();
  }
  return sharedEnv;
}

// Keep the cold Wasm start outside the individual mutation histories.
beforeAll(async () => {
  sharedPg ??= openTestPGlite({ extensions: { vector } });
  await sharedPg.exec("CREATE EXTENSION IF NOT EXISTS vector");
});
afterAll(cleanupSharedEnv);

type ViewDefinitionCase =
  | "write"
  | "keylessUnique"
  | "ordinaryWindow"
  | "autoWindow"
  | "distanceOrder"
  | "distanceSelection";

function definitionSchema(
  kind: Exclude<ViewDefinitionCase, "write" | "keylessUnique">
) {
  if (kind === "ordinaryWindow" || kind === "autoWindow") {
    const source = s.model({ id: s.int().id() });
    const report = s.view(() => source, { select: { id: true }, take: 2 });
    return {
      source,
      report:
        kind === "autoWindow"
          ? report.materialized({ refresh: "auto" })
          : report,
    };
  }
  const source = s.model({
    id: s.int().id(),
    embedding: s.vector().dimension(2),
  });
  const of = () => source;
  switch (kind) {
    case "distanceOrder":
      return {
        source,
        report: s.view(of, {
          select: { id: true },
          take: 2,
          orderBy: { embedding: { _distance: { to: [1, 0], metric: "l2" } } },
        }),
      };
    default:
      return {
        source,
        report: s.view(of, {
          select: {
            id: true,
            embedding: { _distance: { to: [1, 0], metric: "l2" } },
          },
        }),
      };
  }
}

async function viewOperation(
  kind: "write" | "keylessUnique"
): Promise<string | ObservedProductionError> {
  const driver = new SQLite3Driver();
  try {
    const source = s.model({ id: s.int().id(), title: s.string() });
    const report = s.view(() => source, { select: { title: true } });
    const client = createClient({ schema: { source, report }, driver });
    const pushed = await runObserved(() => push(client));
    if (!pushed.ok) return pushed.error;
    await client.source.create({ data: { id: 1, title: "alpha" } });
    let sends = 0;
    let checkingRefusal = false;
    const unexpectedSend = new UnsupportedOperationError(
      "View reached dispatch"
    );
    const db = client.$extends(
      extension(
        "view-admission",
        unit(
          (_u, next) => {
            sends++;
            if (checkingRefusal) throw unexpectedSend;
            return next();
          },
          ["statement"]
        )
      )
    );
    const readControl = await runObserved(() => db.report.findMany());
    if (!readControl.ok) return readControl.error;
    const rows = readControl.value;
    if (sends === 0 || rows.length !== 1 || rows[0]?.title !== "alpha")
      return "failed control";
    sends = 0;
    checkingRefusal = true;
    const operation = kind === "write" ? "deleteMany" : "findUnique";
    const args = kind === "write" ? {} : { where: { title: "alpha" } };
    try {
      await Reflect.apply(Reflect.get(db.report, operation), db.report, [args]);
      return "accepted";
    } catch (error) {
      if (error === unexpectedSend && sends > 0) return "sent";
      if (
        error instanceof ValidationError &&
        error.code === VibORMErrorCode.VALIDATION_FAILED
      )
        return "validated instead of refused";
      if (
        !(error instanceof UnsupportedOperationError) ||
        error.code !== VibORMErrorCode.UNSUPPORTED_OPERATION ||
        error.meta.model !== "report" ||
        error.meta.operation !== operation
      )
        return observeProductionError(error);
      return sends === 0 ? "refused" : "sent";
    }
  } finally {
    await driver.disconnect();
  }
}

oracleProperty<ViewDefinitionCase, string>({
  id: "viborm.views.definition-admission",
  law: {
    statement:
      "An ordinary view may take a window. A trigger-maintained view cannot take one, and neither an order nor a selection by distance can bind a per-call vector in a view. Writes and keyless unique reads are refused before dispatch.",
    authority:
      "docs/content/docs/schema/views.mdx — root query clauses and restrictions for automatic refresh.",
    limits:
      "Definition checks use PGlite migration previews. Runtime checks exercise deleteMany and findUnique on a keyless SQLite view after a successful read.",
  },
  owns: [
    "src/query-engine/raptor3/kept-view.ts",
    "src/query-engine/raptor3/view-body.ts",
    "src/query-engine/raptor3/shared/schema.ts",
  ],
  histories: {
    enumerated: [
      "write",
      "keylessUnique",
      "ordinaryWindow",
      "autoWindow",
      "distanceOrder",
      "distanceSelection",
    ],
    states: [
      "write",
      "keylessUnique",
      "ordinaryWindow",
      "autoWindow",
      "distanceOrder",
      "distanceSelection",
    ],
  },
  label: (kind) => kind,
  model: (kind) => (kind === "ordinaryWindow" ? "planned" : "refused"),
  driver: async (kind, observe) => {
    if (kind === "write" || kind === "keylessUnique") {
      observe("definition", await viewOperation(kind));
      return;
    }
    const driver = new PGliteDriver({ client: sharedPg, pgvector: true });
    const client = createClient({ schema: definitionSchema(kind), driver });
    try {
      const preview = await push(client, { dryRun: true });
      observe("definition", preview.outcome);
    } catch (error) {
      if (
        !(error instanceof UnsupportedOperationError) ||
        error.code !== VibORMErrorCode.UNSUPPORTED_OPERATION ||
        error.meta.model !== "report"
      ) {
        observe("definition", observeProductionError(error));
        return;
      }
      observe("definition", "refused");
    }
  },
  reached: (kind, trace) =>
    trace.some(
      (o) =>
        o.checkpoint === "definition" &&
        !isObservedProductionError(o.value) &&
        o.value === (kind === "ordinaryWindow" ? "planned" : "refused")
    )
      ? [kind]
      : [],
  check: (_kind, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "definition")?.value;
    if (isObservedProductionError(actual)) {
      return violation(
        "definition",
        formatObservedProductionError(actual),
        "view definition admission"
      );
    }
    return (
      differs("definition", "view definition admission", actual, expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects unexpected error during view definition admission",
      law: "view definition admission",
      history: { enumerated: "write" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            kind: "unexpected-error",
            name: "MigrationError",
            code: VibORMErrorCode.MIGRATION_DRIFT,
            statementIndex: null,
          },
        })),
    },
    {
      name: "rejects a write refused after dispatch",
      law: "view definition admission",
      history: { enumerated: "write" },
      corrupt: (trace) => trace.map((o) => ({ ...o, value: "sent" })),
    },
    {
      name: "rejects accidental acceptance of a window in a trigger-maintained view",
      law: "view definition admission",
      history: { enumerated: "autoWindow" },
      corrupt: (trace) => trace.map((o) => ({ ...o, value: "planned" })),
    },
    {
      name: "rejects a blanket refusal of windows",
      law: "view definition admission",
      history: { enumerated: "ordinaryWindow" },
      corrupt: (trace) => trace.map((o) => ({ ...o, value: "refused" })),
    },
  ],
});

// =============================================================================
// Pure JS Reference Model (Zero imports from `src/query-engine`)
// =============================================================================

interface SaleRow {
  id: string;
  shopId: string;
  customerId: string | null;
  status: "paid" | "draft";
  amount: number | null;
  memo: string | null;
}

interface PaidRow {
  readonly id: string;
  readonly shopId: string;
  readonly customerId: string | null;
  readonly amount: number | null;
}

interface ByShopRow {
  readonly shopId: string;
  readonly count: number;
  readonly sumAmount: number | null;
  readonly maxAmount: number | null;
  readonly minAmount: number | null;
}

interface ViewSnapshot {
  readonly paid: readonly PaidRow[];
  readonly byShop: readonly ByShopRow[];
}

interface ModelState {
  regions: Set<string>;
  shops: Map<string, string>; // shopId -> regionId
  customers: Set<string>;
  sales: Map<string, SaleRow>;
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function initialModelState(): ModelState {
  return {
    regions: new Set(["reg1", "reg2"]),
    shops: new Map([
      ["sh1", "reg1"],
      ["sh2", "reg1"],
      ["sh3", "reg2"],
    ]),
    customers: new Set(["c1", "c2"]),
    sales: new Map([
      [
        "s1",
        {
          id: "s1",
          shopId: "sh1",
          customerId: "c1",
          status: "paid",
          amount: 10,
          memo: "m1",
        },
      ],
      [
        "s2",
        {
          id: "s2",
          shopId: "sh1",
          customerId: "c2",
          status: "paid",
          amount: 25,
          memo: null,
        },
      ],
      [
        "s3",
        {
          id: "s3",
          shopId: "sh2",
          customerId: "c1",
          status: "draft",
          amount: 50,
          memo: "m3",
        },
      ],
      [
        "s4",
        {
          id: "s4",
          shopId: "sh3",
          customerId: null,
          status: "paid",
          amount: null,
          memo: null,
        },
      ],
    ]),
  };
}

function cloneModel(st: ModelState): ModelState {
  return {
    regions: new Set(st.regions),
    shops: new Map(st.shops),
    customers: new Set(st.customers),
    sales: new Map([...st.sales.entries()].map(([k, v]) => [k, { ...v }])),
  };
}

function computeModelViews(st: ModelState): ViewSnapshot {
  const paidSales = [...st.sales.values()]
    .filter((r) => r.status === "paid")
    .sort((a, b) => cmpStr(a.id, b.id));

  const paid: PaidRow[] = paidSales.map((r) => ({
    id: r.id,
    shopId: r.shopId,
    customerId: r.customerId,
    amount: r.amount,
  }));

  const grouped = new Map<string, SaleRow[]>();
  for (const r of paidSales) {
    const arr = grouped.get(r.shopId) ?? [];
    arr.push(r);
    grouped.set(r.shopId, arr);
  }

  const byShop: ByShopRow[] = [...grouped.entries()]
    .sort(([a], [b]) => cmpStr(a, b))
    .map(([shopId, rows]) => {
      const nums = rows
        .map((r) => r.amount)
        .filter((a): a is number => a !== null);
      return {
        shopId,
        count: rows.length,
        sumAmount: nums.length === 0 ? null : nums.reduce((x, y) => x + y, 0),
        maxAmount: nums.length === 0 ? null : Math.max(...nums),
        minAmount: nums.length === 0 ? null : Math.min(...nums),
      };
    });

  return { paid, byShop };
}

// =============================================================================
// Commands & Arbitraries (100% shrinkable without context)
// =============================================================================

type VaCommand =
  | {
      readonly kind: "createSale";
      readonly id: string;
      readonly shopId: string;
      readonly customerId: string | null;
      readonly status: "paid" | "draft";
      readonly amount: number | null;
    }
  | {
      readonly kind: "updateSale";
      readonly id: string;
      readonly newShopId: string;
      readonly newStatus: "paid" | "draft";
      readonly newAmount: number | null;
      readonly newMemo: string | null;
    }
  | {
      readonly kind: "upsertSale";
      readonly id: string;
      readonly shopId: string;
      readonly status: "paid" | "draft";
      readonly amount: number | null;
    }
  | {
      readonly kind: "deleteSale";
      readonly id: string;
    }
  | {
      readonly kind: "cascadeDelete";
      readonly target: "shop" | "region" | "customer";
      readonly id: string;
    }
  | {
      readonly kind: "savepointRollback";
      readonly outerSaleId: string;
      readonly outerShopId: string;
      readonly innerMoveSaleId: string;
      readonly innerShopId: string;
    };

const saleIdArb = fc.constantFrom("s1", "s2", "s3", "s4", "s5", "s6");
const createSaleIdArb = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom("s5", "s6", "s7", "s8") },
  { weight: 1, arbitrary: fc.constantFrom("s1", "s2") }
);
const shopIdArb = fc.constantFrom("sh1", "sh2", "sh3");
const customerIdArb = fc.constantFrom<string | null>("c1", "c2", null);
const statusArb = fc.constantFrom<"paid" | "draft">("paid", "draft");
const amountArb = fc.constantFrom<number | null>(null, -5, 0, 10, 25, 100);
const memoArb = fc.constantFrom<string | null>(null, "note-a", "note-b");

const vaCommandArb: fc.Arbitrary<VaCommand> = fc.oneof(
  fc.record({
    kind: fc.constant("createSale" as const),
    id: createSaleIdArb,
    shopId: shopIdArb,
    customerId: customerIdArb,
    status: statusArb,
    amount: amountArb,
  }),
  fc.record({
    kind: fc.constant("updateSale" as const),
    id: saleIdArb,
    newShopId: shopIdArb,
    newStatus: statusArb,
    newAmount: amountArb,
    newMemo: memoArb,
  }),
  fc.record({
    kind: fc.constant("upsertSale" as const),
    id: saleIdArb,
    shopId: shopIdArb,
    status: statusArb,
    amount: amountArb,
  }),
  fc.record({
    kind: fc.constant("deleteSale" as const),
    id: saleIdArb,
  }),
  fc.oneof(
    fc.record({
      kind: fc.constant("cascadeDelete" as const),
      target: fc.constant("shop" as const),
      id: fc.constantFrom("sh2", "sh3"),
    }),
    fc.record({
      kind: fc.constant("cascadeDelete" as const),
      target: fc.constant("region" as const),
      id: fc.constant("reg2"),
    }),
    fc.record({
      kind: fc.constant("cascadeDelete" as const),
      target: fc.constant("customer" as const),
      id: fc.constantFrom("c1", "c2"),
    })
  ),
  fc.record({
    kind: fc.constant("savepointRollback" as const),
    outerSaleId: fc.constantFrom("sp1", "sp2"),
    outerShopId: fc.constantFrom("sh1", "sh2"),
    innerMoveSaleId: fc.constantFrom("s1", "s2"),
    innerShopId: fc.constantFrom("sh2", "sh3"),
  })
);

const vaHistoryArb = fc.array(vaCommandArb, { minLength: 1, maxLength: 10 });

function applyVaCommandToModel(
  st0: ModelState,
  cmd: VaCommand
): { readonly state: ModelState; readonly ok: boolean } {
  const st = cloneModel(st0);
  switch (cmd.kind) {
    case "createSale": {
      if (st.sales.has(cmd.id)) return { state: st0, ok: false };
      if (!st.shops.has(cmd.shopId)) return { state: st0, ok: false };
      if (cmd.customerId !== null && !st.customers.has(cmd.customerId)) {
        return { state: st0, ok: false };
      }
      st.sales.set(cmd.id, {
        id: cmd.id,
        shopId: cmd.shopId,
        customerId: cmd.customerId,
        status: cmd.status,
        amount: cmd.amount,
        memo: null,
      });
      return { state: st, ok: true };
    }
    case "updateSale": {
      const existing = st.sales.get(cmd.id);
      if (!existing) return { state: st0, ok: false };
      if (!st.shops.has(cmd.newShopId)) return { state: st0, ok: false };
      st.sales.set(cmd.id, {
        ...existing,
        shopId: cmd.newShopId,
        status: cmd.newStatus,
        amount: cmd.newAmount,
        memo: cmd.newMemo,
      });
      return { state: st, ok: true };
    }
    case "upsertSale": {
      if (!st.shops.has(cmd.shopId)) return { state: st0, ok: false };
      const existing = st.sales.get(cmd.id);
      if (existing) {
        st.sales.set(cmd.id, {
          ...existing,
          shopId: cmd.shopId,
          status: cmd.status,
          amount: cmd.amount,
        });
      } else {
        st.sales.set(cmd.id, {
          id: cmd.id,
          shopId: cmd.shopId,
          customerId: null,
          status: cmd.status,
          amount: cmd.amount,
          memo: null,
        });
      }
      return { state: st, ok: true };
    }
    case "deleteSale": {
      if (!st.sales.has(cmd.id)) return { state: st0, ok: false };
      st.sales.delete(cmd.id);
      return { state: st, ok: true };
    }
    case "cascadeDelete": {
      if (cmd.target === "customer") {
        if (!st.customers.has(cmd.id)) return { state: st0, ok: false };
        st.customers.delete(cmd.id);
        for (const r of st.sales.values()) {
          if (r.customerId === cmd.id) r.customerId = null;
        }
        return { state: st, ok: true };
      }
      if (cmd.target === "shop") {
        if (!st.shops.has(cmd.id)) return { state: st0, ok: false };
        st.shops.delete(cmd.id);
        for (const [sid, r] of [...st.sales.entries()]) {
          if (r.shopId === cmd.id) st.sales.delete(sid);
        }
        return { state: st, ok: true };
      }
      // region cascade -> shops -> sales
      if (!st.regions.has(cmd.id)) return { state: st0, ok: false };
      st.regions.delete(cmd.id);
      const deadShops = new Set<string>();
      for (const [shId, regId] of [...st.shops.entries()]) {
        if (regId === cmd.id) {
          deadShops.add(shId);
          st.shops.delete(shId);
        }
      }
      for (const [sid, r] of [...st.sales.entries()]) {
        if (deadShops.has(r.shopId)) st.sales.delete(sid);
      }
      return { state: st, ok: true };
    }
    case "savepointRollback": {
      // Outer tx creates/upserts outerSaleId, inner savepoint mutates & rolls back!
      if (!st.shops.has(cmd.outerShopId)) return { state: st0, ok: false };
      st.sales.set(cmd.outerSaleId, {
        id: cmd.outerSaleId,
        shopId: cmd.outerShopId,
        customerId: null,
        status: "paid",
        amount: 7,
        memo: "outer-committed",
      });
      return { state: st, ok: true };
    }
    default: {
      const _never: never = cmd;
      throw new Error(String(_never));
    }
  }
}

// =============================================================================
// Live Execution & Verification
// =============================================================================

async function resetAndSeedVaClient(client: VaClient): Promise<void> {
  await client.sale.deleteMany({});
  await client.shop.deleteMany({});
  await client.region.deleteMany({});
  await client.customer.deleteMany({});

  await client.region.createMany({ data: [{ id: "reg1" }, { id: "reg2" }] });
  await client.shop.createMany({
    data: [
      { id: "sh1", regionId: "reg1" },
      { id: "sh2", regionId: "reg1" },
      { id: "sh3", regionId: "reg2" },
    ],
  });
  await client.customer.createMany({ data: [{ id: "c1" }, { id: "c2" }] });
  const init = initialModelState();
  await client.sale.createMany({ data: [...init.sales.values()] });
}

async function readAutoViews(client: VaClient): Promise<ViewSnapshot> {
  const [paid, byShopRaw] = await Promise.all([
    client.paidView.findMany({
      orderBy: { id: "asc" },
      select: { id: true, shopId: true, customerId: true, amount: true },
    }),
    client.byShopView.findMany({
      orderBy: { shopId: "asc" },
      select: {
        shopId: true,
        count: true,
        sumAmount: true,
        maxAmount: true,
        minAmount: true,
      },
    }),
  ]);
  return {
    paid,
    byShop: byShopRaw.map((g) => ({
      shopId: g.shopId,
      count: Number(g.count),
      sumAmount: g.sumAmount === null ? null : Number(g.sumAmount),
      maxAmount: g.maxAmount === null ? null : Number(g.maxAmount),
      minAmount: g.minAmount === null ? null : Number(g.minAmount),
    })),
  };
}

async function readLiveSourceEquivalent(
  client: VaClient
): Promise<ViewSnapshot> {
  const [paid, byShopRaw] = await Promise.all([
    client.sale.findMany({
      where: { status: "paid" },
      orderBy: { id: "asc" },
      select: { id: true, shopId: true, customerId: true, amount: true },
    }),
    client.sale.groupBy({
      where: { status: "paid" },
      by: ["shopId"],
      _count: true,
      _sum: { amount: true },
      _max: { amount: true },
      _min: { amount: true },
      orderBy: { shopId: "asc" },
    }),
  ]);
  return {
    paid,
    byShop: byShopRaw.map((g) => ({
      shopId: g.shopId,
      count: Number(g._count),
      sumAmount: g._sum.amount === null ? null : Number(g._sum.amount),
      maxAmount: g._max.amount === null ? null : Number(g._max.amount),
      minAmount: g._min.amount === null ? null : Number(g._min.amount),
    })),
  };
}

async function executeVaCommandLive(
  client: VaClient,
  cmd: VaCommand
): Promise<boolean> {
  try {
    switch (cmd.kind) {
      case "createSale":
        await client.sale.create({
          data: {
            id: cmd.id,
            shopId: cmd.shopId,
            customerId: cmd.customerId,
            status: cmd.status,
            amount: cmd.amount,
            memo: null,
          },
        });
        return true;
      case "updateSale":
        await client.sale.update({
          where: { id: cmd.id },
          data: {
            shopId: cmd.newShopId,
            status: cmd.newStatus,
            amount: cmd.newAmount,
            memo: cmd.newMemo,
          },
        });
        return true;
      case "upsertSale":
        await client.sale.upsert({
          where: { id: cmd.id },
          create: {
            id: cmd.id,
            shopId: cmd.shopId,
            customerId: null,
            status: cmd.status,
            amount: cmd.amount,
            memo: null,
          },
          update: {
            shopId: cmd.shopId,
            status: cmd.status,
            amount: cmd.amount,
          },
        });
        return true;
      case "deleteSale":
        await client.sale.delete({ where: { id: cmd.id } });
        return true;
      case "cascadeDelete":
        if (cmd.target === "customer") {
          await client.customer.delete({ where: { id: cmd.id } });
        } else if (cmd.target === "shop") {
          await client.shop.delete({ where: { id: cmd.id } });
        } else {
          await client.region.delete({ where: { id: cmd.id } });
        }
        return true;
      case "savepointRollback": {
        await client.$transaction(async (tx) => {
          await tx.sale.upsert({
            where: { id: cmd.outerSaleId },
            create: {
              id: cmd.outerSaleId,
              shopId: cmd.outerShopId,
              customerId: null,
              status: "paid",
              amount: 7,
              memo: "outer-committed",
            },
            update: {
              shopId: cmd.outerShopId,
              customerId: null,
              status: "paid",
              amount: 7,
              memo: "outer-committed",
            },
          });
          const rollback = new Error("intentional-savepoint-abort");
          // A preceding cascade can have removed the requested destination.
          const destination = await tx.shop.findUnique({
            where: { id: cmd.innerShopId },
          });
          // Inner savepoint mutates source & views, then aborts cleanly
          try {
            await tx.$transaction(async (sp) => {
              await sp.sale.create({
                data: {
                  id: "sp_rolled_back",
                  shopId: cmd.outerShopId,
                  customerId: null,
                  status: "paid",
                  amount: 999,
                  memo: "never",
                },
              });
              await sp.sale.updateMany({
                where: { id: cmd.innerMoveSaleId },
                data: {
                  shopId: destination?.id ?? cmd.outerShopId,
                  status: "paid",
                  amount: 888,
                },
              });
              const inner = await sp.paidView.findMany({
                where: { id: "sp_rolled_back" },
              });
              if (
                inner.length !== 1 ||
                inner[0]?.shopId !== cmd.outerShopId ||
                inner[0]?.amount !== 999
              ) {
                throw new Error("Savepoint insert missing from the paid view");
              }
              throw rollback;
            });
            throw new Error("Savepoint did not propagate the rollback");
          } catch (error) {
            if (error !== rollback) throw error;
          }
        });
        return true;
      }
      default: {
        const _never: never = cmd;
        throw new Error(String(_never));
      }
    }
  } catch (error) {
    if (cmd.kind === "createSale" && error instanceof UniqueConstraintError)
      return false;
    if (
      (cmd.kind === "updateSale" ||
        cmd.kind === "deleteSale" ||
        cmd.kind === "cascadeDelete") &&
      error instanceof NotFoundError
    )
      return false;
    if (
      cmd.kind !== "deleteSale" &&
      cmd.kind !== "cascadeDelete" &&
      error instanceof ForeignKeyError
    )
      return false;
    throw error;
  }
}

interface DialectViewTrace {
  readonly stepMismatch: string | null;
  readonly refreshMismatch: string | null;
  readonly secondPushOps: number;
  readonly finalView: ViewSnapshot;
  readonly finalLive: ViewSnapshot;
}

async function runVaDialect(
  client: VaClient,
  dialect: "postgres" | "sqlite",
  secondPushOps: number,
  commands: readonly VaCommand[]
): Promise<DialectViewTrace> {
  await resetAndSeedVaClient(client);
  let model = initialModelState();
  let stepMismatch: string | null = null;

  const checkViews = async (stepLabel: string) => {
    const auto = await readAutoViews(client);
    const live = await readLiveSourceEquivalent(client);
    const expected = computeModelViews(model);
    if (
      differs("auto-vs-live", "auto === live", auto, live) !== undefined &&
      stepMismatch === null
    ) {
      stepMismatch = `${dialect} ${stepLabel}: auto view !== live source query (auto=${JSON.stringify(auto)}, live=${JSON.stringify(live)})`;
    }
    if (
      differs("auto-vs-model", "auto === model", auto, expected) !==
        undefined &&
      stepMismatch === null
    ) {
      stepMismatch = `${dialect} ${stepLabel}: auto view !== JS model (auto=${JSON.stringify(auto)}, model=${JSON.stringify(expected)})`;
    }
  };

  await checkViews("initial");

  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i]!;
    const modelStep = applyVaCommandToModel(model, cmd);
    const liveOk = await executeVaCommandLive(client, cmd);
    if (liveOk !== modelStep.ok && stepMismatch === null) {
      stepMismatch = `${dialect} step ${i} (${cmd.kind}): outcome mismatch (liveOk=${String(liveOk)}, modelOk=${String(modelStep.ok)})`;
    }
    if (liveOk) {
      model = modelStep.state;
    }
    await checkViews(`step ${i} (${cmd.kind})`);
  }

  // Law 2: $refresh() changes zero rows of either auto view
  const beforeRefresh = await readAutoViews(client);
  await client.paidView.$refresh();
  await client.byShopView.$refresh();
  const afterRefresh = await readAutoViews(client);
  const refreshMismatch =
    differs("refresh", "$refresh is a no-op", afterRefresh, beforeRefresh) !==
    undefined
      ? `${dialect}: $refresh() altered auto view rows (before=${JSON.stringify(beforeRefresh)}, after=${JSON.stringify(afterRefresh)})`
      : null;

  const finalLive = await readLiveSourceEquivalent(client);
  return {
    stepMismatch,
    refreshMismatch,
    secondPushOps,
    finalView: afterRefresh,
    finalLive,
  };
}

// =============================================================================
// Fixed History & Oracle Property
// =============================================================================

const GROUP_KEY_MOVE_AND_CASCADE_HISTORY: readonly VaCommand[] = [
  // Move paid sale s1 from sh1 -> sh2 (creates sh2 group, updates sh1 group)
  {
    kind: "updateSale",
    id: "s1",
    newShopId: "sh2",
    newStatus: "paid",
    newAmount: 10,
    newMemo: "note-a",
  },
  // Move paid sale s2 from sh1 -> sh2 (empties sh1 group completely!)
  {
    kind: "updateSale",
    id: "s2",
    newShopId: "sh2",
    newStatus: "paid",
    newAmount: 25,
    newMemo: null,
  },
  // Savepoint rollback inside transaction must revert view triggers too
  {
    kind: "savepointRollback",
    outerSaleId: "sp1",
    outerShopId: "sh1",
    innerMoveSaleId: "s1",
    innerShopId: "sh3",
  },
  // 2-hop grandparent FK cascade (region reg2 -> shop sh3 -> sale s4)
  {
    kind: "cascadeDelete",
    target: "region",
    id: "reg2",
  },
  // Customer setNull cascade updates paidView.customerId
  {
    kind: "cascadeDelete",
    target: "customer",
    id: "c1",
  },
  // Upsert existing + upsert new
  {
    kind: "upsertSale",
    id: "s1",
    shopId: "sh1",
    status: "draft",
    amount: 0,
  },
  {
    kind: "upsertSale",
    id: "s5",
    shopId: "sh2",
    status: "paid",
    amount: 100,
  },
];

interface DualViewTrace {
  readonly pg: DialectViewTrace;
  readonly sq: DialectViewTrace;
}

oracleProperty<readonly VaCommand[], ViewSnapshot>({
  id: "viborm.views.auto-maintained-triggers",
  law: {
    statement:
      "After every write (`create`, `update` including group-key moves, `upsert`, `delete`, FK cascades/setNull, and savepoint rollbacks), reading filtered and grouped `refresh: 'auto'` materialized views equals the live source query and pure JS model; `$refresh()` changes nothing; and a second `push` plans 0 operations on PGlite and SQLite3.",
    authority:
      "docs/content/docs/schema/views.mdx — Kept current by triggers, Migrations; docs/content/docs/client/transactions.mdx — Error handling",
    limits:
      "Refresh equality assumes unchanged sources. Grouped auto maintenance is unsupported on MySQL. Non-nullable group key (`shopId`) on PGlite and SQLite3.",
  },
  owns: [
    "src/migrations/drivers/sql.ts",
    "src/migrations/view.ts",
    "src/query-engine/raptor3/kept-view.ts",
    "src/query-engine/raptor3/view-body.ts",
  ],
  histories: {
    fixed: [
      {
        name: "group-key-move-empty-group-savepoint-and-cascade",
        history: GROUP_KEY_MOVE_AND_CASCADE_HISTORY,
      },
    ],
    arbitrary: vaHistoryArb,
    fixedSeeds: [20_260_906],
    runs: 25,
    bases: 2,
    states: [
      "groupKeyMoveEmptiesOldGroup",
      "grandparentRegionCascadeUpdatesView",
      "customerSetNullUpdatesFilteredView",
      "savepointRollbackRevertsViewTrigger",
      "upsertCreatesSaleInView",
      "upsertUpdatesSaleInView",
    ],
    measured: ["refusedWriteLeavesViewUnchanged"],
    constructed: [
      {
        name: "group-key-move-empties-group-on-base",
        enters: [
          "groupKeyMoveEmptiesOldGroup",
          "upsertCreatesSaleInView",
          "upsertUpdatesSaleInView",
        ],
        build: (base) => [
          {
            kind: "updateSale",
            id: "s1",
            newShopId: "sh2",
            newStatus: "paid",
            newAmount: 10,
            newMemo: "note-a",
          },
          {
            kind: "updateSale",
            id: "s2",
            newShopId: "sh2",
            newStatus: "paid",
            newAmount: 25,
            newMemo: null,
          },
          {
            kind: "upsertSale",
            id: "s5",
            shopId: "sh2",
            status: "paid",
            amount: 100,
          },
          {
            kind: "upsertSale",
            id: "s1",
            shopId: "sh2",
            status: "paid",
            amount: 25,
          },
          ...base.slice(0, 6),
        ],
      },
      {
        name: "cascade-setnull-and-savepoint-rollback-on-base",
        enters: [
          "grandparentRegionCascadeUpdatesView",
          "customerSetNullUpdatesFilteredView",
          "savepointRollbackRevertsViewTrigger",
        ],
        build: (base) => [
          {
            kind: "savepointRollback",
            outerSaleId: "sp1",
            outerShopId: "sh1",
            innerMoveSaleId: "s1",
            innerShopId: "sh3",
          },
          {
            kind: "cascadeDelete",
            target: "region",
            id: "reg2",
          },
          {
            kind: "cascadeDelete",
            target: "customer",
            id: "c1",
          },
          ...base.slice(0, 7),
        ],
      },
    ],
  },
  model: (commands) => {
    let st = initialModelState();
    for (const cmd of commands) {
      const next = applyVaCommandToModel(st, cmd);
      if (next.ok) st = next.state;
    }
    return computeModelViews(st);
  },
  driver: async (commands, observe) => {
    try {
      await rotatePgIfNeeded();
      const env = await ensureVaEnv();
      const pg = await runVaDialect(
        env.pgClient,
        "postgres",
        env.pgSecondPushOps,
        commands
      );
      const sq = await runVaDialect(
        env.sqClient,
        "sqlite",
        env.sqSecondPushOps,
        commands
      );
      let st = initialModelState();
      for (const cmd of commands) {
        const beforeGroups = new Set(
          computeModelViews(st).byShop.map((g) => g.shopId)
        );
        const prevSale =
          cmd.kind === "updateSale" || cmd.kind === "upsertSale"
            ? st.sales.get(cmd.id)
            : undefined;
        const step = applyVaCommandToModel(st, cmd);
        if (!step.ok) {
          if (pg.stepMismatch === null && sq.stepMismatch === null)
            observe("reach", "refusedWriteLeavesViewUnchanged");
          continue;
        }
        const afterGroups = new Set(
          computeModelViews(step.state).byShop.map((g) => g.shopId)
        );
        if (
          cmd.kind === "updateSale" &&
          prevSale !== undefined &&
          prevSale.shopId !== cmd.newShopId &&
          beforeGroups.has(prevSale.shopId) &&
          !afterGroups.has(prevSale.shopId)
        ) {
          observe("reach", "groupKeyMoveEmptiesOldGroup");
        }
        if (cmd.kind === "cascadeDelete" && cmd.target === "region") {
          observe("reach", "grandparentRegionCascadeUpdatesView");
        }
        if (cmd.kind === "cascadeDelete" && cmd.target === "customer") {
          observe("reach", "customerSetNullUpdatesFilteredView");
        }
        if (
          cmd.kind === "savepointRollback" &&
          pg.stepMismatch === null &&
          sq.stepMismatch === null
        ) {
          observe("reach", "savepointRollbackRevertsViewTrigger");
        }
        if (cmd.kind === "upsertSale") {
          observe(
            "reach",
            prevSale === undefined
              ? "upsertCreatesSaleInView"
              : "upsertUpdatesSaleInView"
          );
        }
        st = step.state;
      }
      observe("views", { pg, sq } satisfies DualViewTrace);
    } catch (err) {
      observe("error", err instanceof Error ? err.message : String(err));
    }
  },
  check: (_commands, observations, expected) => {
    const errObs = observations.find((o) => o.checkpoint === "error");
    if (errObs !== undefined) {
      return violation(
        "views.runtime",
        `unexpected runtime/DDL error: ${String(errObs.value)}`,
        "auto view === live source query === JS model"
      );
    }
    const out = observations.find((o) => o.checkpoint === "views")?.value as
      | DualViewTrace
      | undefined;
    if (!out) {
      return violation(
        "views",
        "missing auto-view observation",
        "auto view === live source query === JS model"
      );
    }
    for (const [label, trace] of [
      ["postgres", out.pg],
      ["sqlite", out.sq],
    ] as const) {
      if (trace.secondPushOps !== 0) {
        return violation(
          `${label}.secondPush`,
          `second push planned ${trace.secondPushOps} operations (expected 0)`,
          "second push is idempotent"
        );
      }
      if (trace.stepMismatch !== null) {
        return violation(
          `${label}.step`,
          trace.stepMismatch,
          "auto view === live source query === JS model"
        );
      }
      if (trace.refreshMismatch !== null) {
        return violation(
          `${label}.refresh`,
          trace.refreshMismatch,
          "$refresh changes zero rows"
        );
      }
      const viewDiff = differs(
        `${label}.finalView`,
        "auto view === live source query === JS model",
        trace.finalView,
        expected
      );
      if (viewDiff) return viewDiff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects stale group left behind after moving group key",
      law: "auto view === live source query === JS model",
      history: { fixed: "group-key-move-empty-group-savepoint-and-cascade" },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "views") return o;
          const dual = o.value as DualViewTrace;
          return {
            ...o,
            value: {
              ...dual,
              sq: {
                ...dual.sq,
                finalView: {
                  ...dual.sq.finalView,
                  byShop: [
                    ...dual.sq.finalView.byShop,
                    {
                      shopId: "sh_stale",
                      count: 1,
                      sumAmount: 10,
                      maxAmount: 10,
                      minAmount: 10,
                    },
                  ],
                },
              },
            },
          };
        }),
    },
  ],
});

// =============================================================================
// Coverage Health Check: >= 20% success rate for every command kind
// =============================================================================

test("viborm.views.auto-maintained-triggers: every command kind succeeds in >= 20% of generated attempts", () => {
  const samples = fc.sample(vaHistoryArb, { seed: 20_260_906, numRuns: 100 });
  const attempted = new Map<string, number>();
  const succeeded = new Map<string, number>();

  for (const history of samples) {
    let st = initialModelState();
    for (const cmd of history) {
      attempted.set(cmd.kind, (attempted.get(cmd.kind) ?? 0) + 1);
      const next = applyVaCommandToModel(st, cmd);
      if (next.ok) {
        st = next.state;
        succeeded.set(cmd.kind, (succeeded.get(cmd.kind) ?? 0) + 1);
      }
    }
  }

  for (const kind of [
    "createSale",
    "updateSale",
    "upsertSale",
    "deleteSale",
    "cascadeDelete",
    "savepointRollback",
  ]) {
    const total = attempted.get(kind) ?? 0;
    const ok = succeeded.get(kind) ?? 0;
    expect(total, `kind=${kind} never generated`).toBeGreaterThan(0);
    expect(
      ok / total,
      `kind=${kind} success rate ${ok}/${total} < 20%`
    ).toBeGreaterThanOrEqual(0.2);
  }
});
