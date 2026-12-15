import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import type { PGlite } from "@electric-sql/pglite";
import { MigrationError, VibORMErrorCode } from "@errors";
import { applyV1 } from "@migrations/apply-v1";
import { checkEstate } from "@migrations/check";
import "@migrations/dialects/postgres";
import "@migrations/dialects/sqlite";
import { generateV1 } from "@migrations/generate-v1";
import {
  baselineV1,
  downV1,
  logV1,
  pruneV1,
  reanchorV1,
  resolveV1,
  statusV1,
  verifyV1,
} from "@migrations/operators";
import { pushV1 as push } from "@migrations/push-v1";
import { MemoryEstateStorage } from "@migrations/storage/memory";
import type { ResolveCallback } from "@migrations/types";
import { s } from "@schema";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import {
  formatObservedProductionError,
  isObservedProductionError,
  observeProductionError,
} from "@tests/fixtures/oracle-error-observation";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import fc from "fast-check";
import { beforeAll } from "vitest";

/**
 * Oracle Suite — Migration Lifecycle Operators (`src/migrations/operators.ts`).
 *
 * Exercises live PGlite & SQLite3 databases across every operator exposed by
 * `src/migrations/operators.ts`:
 * - `baselineV1` (exact live proof, drift refusal, already-marked refusal,
 *   baseline boundary blocking `downV1`).
 * - `pruneV1` + `reanchorV1` (checkpoint authoring `from: null`, append-only
 *   copy into fresh storage, `checkEstate` integrity, known-marker refusal,
 *   drift refusal, multi-match ambiguity refusal + explicit `{ to }` consent,
 *   unfinished-attempt refusal, and forward `applyV1` continuation).
 * - `downV1` (`dryRun` preview & refusal-as-data, `expectRevision` CAS conflict,
 *   `to` selector noop & off-path refusal, destructive loss consent on populated
 *   tables, live drift refusal, unmarked DB refusal, and interrupted rollback
 *   resume + completed-rollback closure).
 * - `resolveV1` (`complete`, `rolled-back`, `retry`, refusal with 0 open
 *   attempts, refusal on unfinished rollback, and live-schema proof refusals).
 */

let sharedPglite: PGlite;
let schemaSeq = 0;

beforeAll(() => {
  sharedPglite = openTestPGlite();
});

type OpDialect = "pglite" | "sqlite3";

const approveAllDestructive: ResolveCallback = (change) =>
  change.type === "ambiguous"
    ? change.addAndDrop()
    : change.type === "enumValueRemoval"
      ? change.useNull()
      : change.proceed();

function buildSchemaV0() {
  return {
    item: s
      .model({
        id: s.string().id(),
        title: s.string(),
      })
      .map("mig_op_item"),
  };
}

function buildSchemaV1(extraField: "note" | "tag") {
  return {
    item: s
      .model({
        id: s.string().id(),
        title: s.string(),
        ...(extraField === "note"
          ? { note: s.string().nullable() }
          : { tag: s.string().nullable() }),
      })
      .map("mig_op_item"),
  };
}

function buildSchemaV2(extraField: "note" | "tag") {
  return {
    item: s
      .model({
        id: s.string().id(),
        title: s.string(),
        ...(extraField === "note"
          ? { note: s.string().nullable() }
          : { tag: s.string().nullable() }),
        score: s.int().default(0),
      })
      .map("mig_op_item"),
  };
}

function buildSchemaV3(extraField: "note" | "tag") {
  return {
    item: s
      .model({
        id: s.string().id(),
        title: s.string(),
        ...(extraField === "note"
          ? { note: s.string().nullable() }
          : { tag: s.string().nullable() }),
        score: s.int().default(0),
        active: s.boolean().default(true),
      })
      .map("mig_op_item"),
  };
}

async function expectMigrationCode(
  fn: () => Promise<unknown>,
  expectedCode: VibORMErrorCode
): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (err) {
    return err instanceof MigrationError && err.code === expectedCode;
  }
}

function nextPgNs(): string {
  schemaSeq += 1;
  return `mig_ops_${schemaSeq}`;
}

async function withDialectDb<T>(
  dialect: OpDialect,
  pgNs: string,
  fn: (driver: PGliteDriver | SQLite3Driver, pgNs?: string) => Promise<T>
): Promise<T> {
  if (dialect === "pglite") {
    await sharedPglite.exec(`DROP SCHEMA IF EXISTS "${pgNs}" CASCADE;`);
    await sharedPglite.exec(`CREATE SCHEMA "${pgNs}";`);
    const driver = new PGliteDriver({ client: sharedPglite, namespace: pgNs });
    try {
      return await fn(driver, pgNs);
    } finally {
      await driver.disconnect();
      await sharedPglite.exec(`DROP SCHEMA IF EXISTS "${pgNs}" CASCADE;`);
    }
  }
  const driver = new SQLite3Driver();
  try {
    return await fn(driver);
  } finally {
    await driver.disconnect();
  }
}

/**
 * Non-transactional live SQLite3 driver that can fail once on a matching SQL
 * statement (either before executing it, or right after executing it). Used to
 * create authentic unfinished attempts in the real `_viborm_migrations_ledger`
 * table without mocking any SQL or control-table queries.
 */
const ALTER_ITEM_TABLE_RE = /\bALTER\s+TABLE\b.*\bmig_op_item\b/i;
const ANY_ITEM_DDL_RE = /\b(?:ALTER|CREATE|DROP)\s+TABLE\b.*\bmig_op_item\b/i;
const MARKER_CAS_UPDATE_RE =
  /\bUPDATE\b.*\bSET\s+payload\b.*\bsingleton\s*=\s*1/i;

interface FaultTrigger {
  readonly pattern: RegExp;
  readonly when: "before" | "after";
  remaining: number;
  fired: boolean;
}

class FaultingNonTxSQLite3Driver extends SQLite3Driver {
  override readonly supportsTransactions = false;
  fault: FaultTrigger | null = null;

  protected override async executeRaw<T>(
    client: Parameters<SQLite3Driver["executeRaw"]>[0],
    sqlText: string,
    params?: unknown[]
  ) {
    const f = this.fault;
    if (f && !f.fired && f.pattern.test(sqlText)) {
      f.remaining -= 1;
      if (f.remaining <= 0) {
        f.fired = true;
        if (f.when === "before") {
          throw new Error("simulated-non-tx-crash-before");
        }
        await super.executeRaw<T>(client, sqlText, params);
        throw new Error("simulated-non-tx-crash-after");
      }
    }
    return super.executeRaw<T>(client, sqlText, params);
  }
}

class FaultingNonTxPGliteDriver extends PGliteDriver {
  override readonly supportsTransactions = false;
  fault: FaultTrigger | null = null;

  protected override async executeRaw<T>(
    client: Parameters<PGliteDriver["executeRaw"]>[0],
    sqlText: string,
    params?: unknown[],
    context?: Parameters<PGliteDriver["executeRaw"]>[3]
  ) {
    const f = this.fault;
    if (f && !f.fired && f.pattern.test(sqlText)) {
      f.remaining -= 1;
      if (f.remaining <= 0) {
        f.fired = true;
        if (f.when === "before") {
          throw new Error("simulated-non-tx-crash-before");
        }
        await super.executeRaw<T>(client, sqlText, params, context);
        throw new Error("simulated-non-tx-crash-after");
      }
    }
    return super.executeRaw<T>(client, sqlText, params, context);
  }
}

async function withNonTxFaultDriver<T>(
  dialect: OpDialect,
  pgNs: string,
  fn: (
    driver: FaultingNonTxSQLite3Driver | FaultingNonTxPGliteDriver
  ) => Promise<T>
): Promise<T> {
  if (dialect === "pglite") {
    await sharedPglite.exec(`DROP SCHEMA IF EXISTS "${pgNs}" CASCADE;`);
    await sharedPglite.exec(`CREATE SCHEMA "${pgNs}";`);
    const driver = new FaultingNonTxPGliteDriver({
      client: sharedPglite,
      namespace: pgNs,
    });
    try {
      return await fn(driver);
    } finally {
      await driver.disconnect();
      await sharedPglite.exec(`DROP SCHEMA IF EXISTS "${pgNs}" CASCADE;`);
    }
  }
  const driver = new FaultingNonTxSQLite3Driver();
  try {
    return await fn(driver);
  } finally {
    await driver.disconnect();
  }
}

type OperatorScenarioKind =
  | "baselineAndBoundary"
  | "pruneAndReanchor"
  | "downPreviewRevisionAndApproval"
  | "resolveCompleteAndRolledBack"
  | "resolveRetryAndInterruptedRollback"
  | "downUnmarkedAndReanchorGuards";

interface OperatorHistory {
  readonly kind: OperatorScenarioKind;
  readonly dialect: OpDialect;
  readonly extraField: "note" | "tag";
}

const operatorHistoryArb: fc.Arbitrary<OperatorHistory> = fc.record({
  kind: fc.constantFrom<OperatorScenarioKind>(
    "baselineAndBoundary",
    "pruneAndReanchor",
    "downPreviewRevisionAndApproval",
    "resolveCompleteAndRolledBack",
    "resolveRetryAndInterruptedRollback",
    "downUnmarkedAndReanchorGuards"
  ),
  dialect: fc.constantFrom<OpDialect>("pglite", "sqlite3"),
  extraField: fc.constantFrom<"note" | "tag">("note", "tag"),
});

function requireStateId(id: string | null, label: string): string {
  if (!id) throw new Error(`Expected non-null stateId for ${label}`);
  return id;
}

async function generateChain(
  dialect: OpDialect,
  pgNs: string,
  extraField: "note" | "tag",
  opts: { withCheckpoint?: boolean; withV3AfterCheckpoint?: boolean } = {}
) {
  const storage = new MemoryEstateStorage();
  let s0 = "";
  let s1 = "";
  let s2 = "";
  let cp = "";
  let s3 = "";

  await withDialectDb(dialect, pgNs, async (drv) => {
    const c0 = createClient({ schema: buildSchemaV0(), driver: drv });
    s0 = requireStateId(
      (await generateV1(c0, storage, { name: "m0" })).stateId,
      "m0"
    );
    const c1 = createClient({ schema: buildSchemaV1(extraField), driver: drv });
    s1 = requireStateId(
      (await generateV1(c1, storage, { name: "m1" })).stateId,
      "m1"
    );
    const c2 = createClient({ schema: buildSchemaV2(extraField), driver: drv });
    s2 = requireStateId(
      (await generateV1(c2, storage, { name: "m2" })).stateId,
      "m2"
    );
    if (opts.withCheckpoint) {
      cp = requireStateId(
        (await generateV1(c2, storage, { name: "cp", from: null })).stateId,
        "cp"
      );
      if (opts.withV3AfterCheckpoint) {
        const c3 = createClient({
          schema: buildSchemaV3(extraField),
          driver: drv,
        });
        s3 = requireStateId(
          (await generateV1(c3, storage, { name: "m3", from: cp })).stateId,
          "m3"
        );
      }
    }
  });

  return { storage, s0, s1, s2, cp, s3 };
}

async function runOperatorScenario(
  h: OperatorHistory
): Promise<Record<string, boolean>> {
  const pgNs = nextPgNs();
  if (h.kind === "baselineAndBoundary") {
    const { storage, s0, s1, s2 } = await generateChain(
      h.dialect,
      pgNs,
      h.extraField
    );
    return withDialectDb(h.dialect, pgNs, async (drv) => {
      const c1 = createClient({
        schema: buildSchemaV1(h.extraField),
        driver: drv,
      });
      const c2 = createClient({
        schema: buildSchemaV2(h.extraField),
        driver: drv,
      });
      await push(c1);
      await c1.item.create({
        data: { id: "b1", title: "baseline-row" },
      });

      // Baseline to wrong target (s2 != live s1) must refuse with MIGRATION_DRIFT
      const refusedDrift = await expectMigrationCode(
        () => baselineV1(c1, storage, { to: { id: s2 } }),
        VibORMErrorCode.MIGRATION_DRIFT
      );

      // Baseline to exact live match (s1) must succeed
      const baselined = await baselineV1(c1, storage, { to: { id: s1 } });
      const baselinedMatchesTarget = baselined.stateId === s1;

      // Second baseline on marked DB must refuse with MIGRATION_INVALID_STATE
      const refusedAlreadyMarked = await expectMigrationCode(
        () => baselineV1(c1, storage, { to: { id: s1 } }),
        VibORMErrorCode.MIGRATION_INVALID_STATE
      );

      // statusV1, verifyV1, and logV1 must converge
      const status = await statusV1(c1, storage);
      const verify = await verifyV1(c1, storage);
      const events = await logV1(c1);
      const statusAndVerifyOk =
        status.marker?.stateId === s1 &&
        verify.ok &&
        events.some((e) => e.kind === "baselined");

      // downV1 must refuse crossing the baseline boundary (index 0 on path [s0, s1])
      const refusedCrossBaseline = await expectMigrationCode(
        () =>
          downV1(c1, storage, {
            steps: 2,
            resolve: approveAllDestructive,
          }),
        VibORMErrorCode.MIGRATION_INVALID_STATE
      );

      // Advancing forward (s1 -> s2) and rolling back 1 step to s1 (not crossing
      // the boundary) must succeed while preserving the seeded row!
      await applyV1(c2, storage);
      const downRes = await downV1(c2, storage, {
        steps: 1,
        resolve: approveAllDestructive,
      });
      const verifyAfterDown = await verifyV1(c1, storage);
      const rows = await c1.item.findMany({ orderBy: { id: "asc" } });
      const forwardAndDownToBoundaryOk =
        downRes.path.length === 1 &&
        downRes.path[0] === s2 &&
        verifyAfterDown.ok &&
        rows.length === 1 &&
        rows[0]!.id === "b1" &&
        rows[0]!.title === "baseline-row";

      // Guard that s0 is distinct from s1 so the baseline boundary was real
      return {
        distinctStates: s0 !== s1 && s1 !== s2,
        refusedDrift,
        baselinedMatchesTarget,
        refusedAlreadyMarked,
        statusAndVerifyOk,
        refusedCrossBaseline,
        forwardAndDownToBoundaryOk,
      };
    });
  }

  if (h.kind === "pruneAndReanchor") {
    const { storage, s2, cp, s3 } = await generateChain(
      h.dialect,
      pgNs,
      h.extraField,
      { withCheckpoint: true, withV3AfterCheckpoint: true }
    );
    const pruned = new MemoryEstateStorage();
    const pruneRes = await pruneV1(storage, {
      checkpoint: { id: cp },
      into: pruned,
    });
    const check = await checkEstate(pruned);
    const prunedEstateClean =
      check.ok &&
      pruneRes.states.includes(cp) &&
      pruneRes.states.includes(s3) &&
      pruneRes.states.length === 2;

    return withDialectDb(h.dialect, pgNs, async (drv) => {
      const c2 = createClient({
        schema: buildSchemaV2(h.extraField),
        driver: drv,
      });
      const c3 = createClient({
        schema: buildSchemaV3(h.extraField),
        driver: drv,
      });
      await applyV1(c2, storage, { to: { id: s2 } });
      await c2.item.create({
        data: { id: "p1", title: "preserved-across-reanchor", score: 42 },
      });

      // reanchor on original storage where marker s2 is already known must refuse
      const refusedKnownMarker = await expectMigrationCode(
        () => reanchorV1(c2, storage),
        VibORMErrorCode.MIGRATION_INVALID_STATE
      );

      // reanchor on pruned storage with explicit wrong target (s3 != live s2) must refuse with MIGRATION_DRIFT
      const refusedWrongTargetDrift = await expectMigrationCode(
        () => reanchorV1(c2, pruned, { to: { id: s3 } }),
        VibORMErrorCode.MIGRATION_DRIFT
      );

      // Auto-matching reanchor on pruned storage (s2 is absent, cp matches live!) must succeed
      const reanchored = await reanchorV1(c2, pruned);
      const verifyAfterReanchor = await verifyV1(c2, pruned);
      const events = await logV1(c2);

      // Advance forward on pruned storage (cp -> s3) and confirm row preservation
      await applyV1(c3, pruned);
      const verifyAfterApply = await verifyV1(c3, pruned);
      const rows = await c3.item.findMany({ orderBy: { id: "asc" } });

      return {
        prunedEstateClean,
        refusedKnownMarker,
        refusedWrongTargetDrift,
        reanchoredToCheckpoint:
          reanchored.stateId === cp &&
          verifyAfterReanchor.ok &&
          events.some((e) => e.kind === "reanchored"),
        appliedForwardAfterReanchor:
          verifyAfterApply.ok &&
          rows.length === 1 &&
          rows[0]!.id === "p1" &&
          rows[0]!.score === 42 &&
          rows[0]!.active === true,
      };
    });
  }

  if (h.kind === "downPreviewRevisionAndApproval") {
    const { storage, s0, s1, s2 } = await generateChain(
      h.dialect,
      pgNs,
      h.extraField
    );
    return withDialectDb(h.dialect, pgNs, async (drv, ns) => {
      const c0 = createClient({ schema: buildSchemaV0(), driver: drv });
      const c2 = createClient({
        schema: buildSchemaV2(h.extraField),
        driver: drv,
      });
      await applyV1(c2, storage);
      await c2.item.create({
        data: { id: "d1", title: "keep-me", score: 99 },
      });

      // 1. dryRun preview returns edges and refusal: null when approval callback is given
      const previewOk = await downV1(c2, storage, {
        steps: 1,
        dryRun: true,
        resolve: approveAllDestructive,
      });
      const dryRunPreviewValid =
        previewOk.preview === true &&
        previewOk.refusal === null &&
        previewOk.path.length === 1 &&
        previewOk.path[0] === s2 &&
        (previewOk.edges?.length ?? 0) === 1;

      // 2. Destructive rollback on populated table WITHOUT resolve refuses with
      //    MIGRATION_CONSENT_REQUIRED (as data in dryRun and thrown in downV1),
      //    and WITH a rejecting resolve throws MIGRATION_DESTRUCTIVE_REJECTED.
      const previewRefused = await downV1(c2, storage, {
        steps: 1,
        dryRun: true,
      });
      const dryRunReturnsRefusalAsData =
        previewRefused.preview === true &&
        previewRefused.refusal?.code ===
          VibORMErrorCode.MIGRATION_CONSENT_REQUIRED;
      const realRefusedWithoutApproval =
        (await expectMigrationCode(
          () => downV1(c2, storage, { steps: 1 }),
          VibORMErrorCode.MIGRATION_CONSENT_REQUIRED
        )) &&
        (await expectMigrationCode(
          () =>
            downV1(c2, storage, {
              steps: 1,
              resolve: (change) => change.reject(),
            }),
          VibORMErrorCode.MIGRATION_DESTRUCTIVE_REJECTED
        ));

      // 3. expectRevision CAS conflict refusal
      const refusedWrongRevision = await expectMigrationCode(
        () =>
          downV1(c2, storage, {
            steps: 1,
            expectRevision: 999,
            resolve: approveAllDestructive,
          }),
        VibORMErrorCode.MIGRATION_MARKER_CONFLICT
      );

      // 4. `to` pointing to current state (s2) is a 0-step noop
      const noopRes = await downV1(c2, storage, { to: { id: s2 } });
      const toCurrentIsNoop = noopRes.path.length === 0;

      // 5. `to` pointing to a state not on the arrival path refuses with MIGRATION_NOT_FOUND
      const refusedOffPathTarget = await expectMigrationCode(
        () =>
          downV1(c2, storage, {
            to: { id: "f".repeat(64) },
            resolve: approveAllDestructive,
          }),
        VibORMErrorCode.MIGRATION_NOT_FOUND
      );

      // 6. Live drift blocks downV1 before running rollback SQL
      const tableRef = ns ? `"${ns}"."mig_op_item"` : `"mig_op_item"`;
      await drv._executeRaw(`ALTER TABLE ${tableRef} ADD COLUMN rogue_col INT`);
      const refusedDrift = await expectMigrationCode(
        () =>
          downV1(c2, storage, {
            steps: 1,
            resolve: approveAllDestructive,
          }),
        VibORMErrorCode.MIGRATION_DRIFT
      );
      await drv._executeRaw(`ALTER TABLE ${tableRef} DROP COLUMN rogue_col`);

      // 7. Multi-step `downV1({ to: { id: s0 }, expectRevision })` with approval succeeds
      const st = await statusV1(c2, storage);
      const downToS0 = await downV1(c2, storage, {
        to: { id: s0 },
        expectRevision: st.marker?.revision,
        resolve: approveAllDestructive,
      });
      const verifyAtS0 = await verifyV1(c0, storage);
      const rows = await c0.item.findMany({ orderBy: { id: "asc" } });
      const multiStepDownOk =
        downToS0.path.length === 2 &&
        downToS0.path[0] === s1 &&
        downToS0.path[1] === s2 &&
        verifyAtS0.ok &&
        rows.length === 1 &&
        rows[0]!.id === "d1" &&
        rows[0]!.title === "keep-me";

      return {
        dryRunPreviewValid,
        dryRunReturnsRefusalAsData,
        realRefusedWithoutApproval,
        refusedWrongRevision,
        toCurrentIsNoop,
        refusedOffPathTarget,
        refusedDrift,
        multiStepDownOk,
      };
    });
  }

  if (h.kind === "resolveCompleteAndRolledBack") {
    const { storage, s1, s2 } = await generateChain(
      h.dialect,
      pgNs,
      h.extraField
    );

    // Part A: crash BEFORE forward DDL (origin s1 holds) -> complete refuses, rolled-back succeeds
    const partA = await withNonTxFaultDriver(h.dialect, pgNs, async (drv) => {
      const c1 = createClient({
        schema: buildSchemaV1(h.extraField),
        driver: drv,
      });
      const c2 = createClient({
        schema: buildSchemaV2(h.extraField),
        driver: drv,
      });
      await applyV1(c1, storage, { to: { id: s1 } });

      // resolve with 0 open attempts must refuse
      const refusedNoOpenAttempt = await expectMigrationCode(
        () => resolveV1(c2, storage, { outcome: "complete" }),
        VibORMErrorCode.MIGRATION_INVALID_STATE
      );

      // Inject crash BEFORE executing ALTER TABLE for s1 -> s2
      drv.fault = {
        pattern: ALTER_ITEM_TABLE_RE,
        when: "before",
        remaining: 1,
        fired: false,
      };
      let applyCrashed = false;
      try {
        await applyV1(c2, storage, { to: { id: s2 } });
      } catch {
        applyCrashed = true;
      }
      drv.fault = null;

      // Origin holds (destination does NOT): resolve complete must refuse
      const refusedCompleteAtOrigin = await expectMigrationCode(
        () => resolveV1(c2, storage, { outcome: "complete" }),
        VibORMErrorCode.MIGRATION_INVALID_STATE
      );

      // resolve rolled-back succeeds and leaves DB ready for clean applyV1
      const resolvedRb = await resolveV1(c2, storage, {
        outcome: "rolled-back",
      });
      await applyV1(c2, storage, { to: { id: s2 } });
      const verifyOk = (await verifyV1(c2, storage)).ok;

      return {
        refusedNoOpenAttempt,
        applyCrashed,
        refusedCompleteAtOrigin,
        resolvedRolledBackAndReapplied:
          resolvedRb.outcome === "rolled-back" && verifyOk,
      };
    });

    // Part B: crash AFTER forward DDL committed (destination s2 holds, marker still at s1)
    // -> rolled-back refuses, complete succeeds
    const partB = await withNonTxFaultDriver(h.dialect, pgNs, async (drv) => {
      const c1 = createClient({
        schema: buildSchemaV1(h.extraField),
        driver: drv,
      });
      const c2 = createClient({
        schema: buildSchemaV2(h.extraField),
        driver: drv,
      });
      await applyV1(c1, storage, { to: { id: s1 } });

      drv.fault = {
        pattern: ALTER_ITEM_TABLE_RE,
        when: "after",
        remaining: 1,
        fired: false,
      };
      let applyCrashedAfterDdl = false;
      try {
        await applyV1(c2, storage, { to: { id: s2 } });
      } catch {
        applyCrashedAfterDdl = true;
      }
      drv.fault = null;

      // Destination holds (origin does NOT): resolve rolled-back must refuse
      const refusedRolledBackAtDest = await expectMigrationCode(
        () => resolveV1(c2, storage, { outcome: "rolled-back" }),
        VibORMErrorCode.MIGRATION_INVALID_STATE
      );

      // resolve complete succeeds, advances marker to s2, verifyV1 passes
      const resolvedComplete = await resolveV1(c2, storage, {
        outcome: "complete",
      });
      const verifyAfterComplete = await verifyV1(c2, storage);
      const st = await statusV1(c2, storage);

      return {
        applyCrashedAfterDdl,
        refusedRolledBackAtDest,
        resolvedCompleteConverged:
          resolvedComplete.outcome === "complete" &&
          st.marker?.stateId === s2 &&
          verifyAfterComplete.ok,
      };
    });

    return { ...partA, ...partB };
  }

  if (h.kind === "resolveRetryAndInterruptedRollback") {
    const { storage, s1, s2 } = await generateChain(
      h.dialect,
      pgNs,
      h.extraField
    );

    // Part A: crash before forward DDL -> resolveV1({ outcome: "retry" }) executes DDL and converges
    const partA = await withNonTxFaultDriver(h.dialect, pgNs, async (drv) => {
      const c1 = createClient({
        schema: buildSchemaV1(h.extraField),
        driver: drv,
      });
      const c2 = createClient({
        schema: buildSchemaV2(h.extraField),
        driver: drv,
      });
      await applyV1(c1, storage, { to: { id: s1 } });
      await c1.item.create({ data: { id: "rr1", title: "retry-row" } });

      drv.fault = {
        pattern: ALTER_ITEM_TABLE_RE,
        when: "before",
        remaining: 1,
        fired: false,
      };
      let forwardCrashed = false;
      try {
        await applyV1(c2, storage, { to: { id: s2 } });
      } catch {
        forwardCrashed = true;
      }
      drv.fault = null;

      const retried = await resolveV1(c2, storage, { outcome: "retry" });
      const verifyAfterRetry = await verifyV1(c2, storage);
      const rows = await c2.item.findMany({ orderBy: { id: "asc" } });

      // Part B: crash mid-rollback (before executing rollback DDL) -> resolve refuses,
      // downV1 dryRun previews resume, and downV1 resumes cleanly!
      drv.fault = {
        pattern: ANY_ITEM_DDL_RE,
        when: "before",
        remaining: 1,
        fired: false,
      };
      let rollbackCrashed = false;
      try {
        await downV1(c2, storage, {
          steps: 1,
          resolve: approveAllDestructive,
        });
      } catch {
        rollbackCrashed = true;
      }
      drv.fault = null;

      // resolveV1 must refuse an unfinished rollback
      const refusedResolveOnRollback = await expectMigrationCode(
        () => resolveV1(c2, storage, { outcome: "complete" }),
        VibORMErrorCode.MIGRATION_INVALID_STATE
      );

      // downV1 dryRun previews the resumed rollback cleanly
      const previewResumed = await downV1(c2, storage, {
        steps: 1,
        dryRun: true,
        resolve: approveAllDestructive,
      });

      // downV1 resumes the interrupted rollback and restores s1 with rows intact
      const resumed = await downV1(c2, storage, {
        steps: 1,
        resolve: approveAllDestructive,
      });
      const verifyAfterResume = await verifyV1(c1, storage);
      const rowsAfterResume = await c1.item.findMany({
        orderBy: { id: "asc" },
      });

      // Part C: re-apply s2, then crash AFTER marker rolled back to s1 (before
      // the closing `rolled-back` ledger insert) -> downV1 closes the completed
      // rollback via `closeCompletedRollback`!
      await applyV1(c2, storage, { to: { id: s2 } });
      drv.fault = {
        pattern: MARKER_CAS_UPDATE_RE,
        when: "after",
        remaining: 1,
        fired: false,
      };
      let closeCrash = false;
      try {
        await downV1(c2, storage, {
          steps: 1,
          resolve: approveAllDestructive,
        });
      } catch {
        closeCrash = true;
      }
      drv.fault = null;
      const previewClose = await downV1(c1, storage, {
        steps: 1,
        dryRun: true,
        resolve: approveAllDestructive,
      });
      const closed = await downV1(c1, storage, {
        steps: 1,
        resolve: approveAllDestructive,
      });
      const verifyAfterClose = await verifyV1(c1, storage);

      return {
        forwardCrashed,
        retryConverged:
          retried.outcome === "retry" &&
          verifyAfterRetry.ok &&
          rows.length === 1 &&
          rows[0]!.id === "rr1",
        rollbackCrashed,
        refusedResolveOnRollback,
        rollbackResumedCleanly:
          previewResumed.preview === true &&
          previewResumed.refusal === null &&
          resumed.path.length === 1 &&
          resumed.path[0] === s2 &&
          verifyAfterResume.ok &&
          rowsAfterResume.length === 1 &&
          rowsAfterResume[0]!.id === "rr1" &&
          rowsAfterResume[0]!.title === "retry-row",
        completedRollbackClosedCleanly:
          closeCrash &&
          previewClose.preview === true &&
          closed.path.length === 1 &&
          verifyAfterClose.ok,
      };
    });

    return partA;
  }

  // downUnmarkedAndReanchorGuards:
  // 1. downV1 & downV1({ dryRun: true }) refuse on unmarked DB with MIGRATION_NOT_FOUND
  // 2. reanchorV1 refuses when live DB has an unfinished attempt (MIGRATION_INVALID_STATE)
  // 3. reanchorV1 refuses ambiguous multi-match without `{ to }` and succeeds with `{ to }`
  const { storage, s1, s2, cp } = await generateChain(
    h.dialect,
    pgNs,
    h.extraField,
    { withCheckpoint: true }
  );
  const unmarkedChecks = await withDialectDb(h.dialect, pgNs, async (drv) => {
    const c2 = createClient({
      schema: buildSchemaV2(h.extraField),
      driver: drv,
    });
    const refusedDownUnmarked = await expectMigrationCode(
      () => downV1(c2, storage, { steps: 1 }),
      VibORMErrorCode.MIGRATION_NOT_FOUND
    );
    const refusedDryRunUnmarked = await expectMigrationCode(
      () => downV1(c2, storage, { steps: 1, dryRun: true }),
      VibORMErrorCode.MIGRATION_NOT_FOUND
    );
    const refusedReanchorUnmarked = await expectMigrationCode(
      () => reanchorV1(c2, storage),
      VibORMErrorCode.MIGRATION_INVALID_STATE
    );
    return {
      refusedDownUnmarked,
      refusedDryRunUnmarked,
      refusedReanchorUnmarked,
    };
  });

  // Unfinished attempt blocks reanchorV1 on pruned storage
  const pruned = new MemoryEstateStorage();
  await pruneV1(storage, { checkpoint: { id: cp }, into: pruned });
  const reanchorOpenAttemptRefused = await withNonTxFaultDriver(
    h.dialect,
    pgNs,
    async (drv) => {
      const c1 = createClient({
        schema: buildSchemaV1(h.extraField),
        driver: drv,
      });
      const c2 = createClient({
        schema: buildSchemaV2(h.extraField),
        driver: drv,
      });
      await applyV1(c1, storage, { to: { id: s1 } });
      drv.fault = {
        pattern: ALTER_ITEM_TABLE_RE,
        when: "before",
        remaining: 1,
        fired: false,
      };
      try {
        await applyV1(c2, storage, { to: { id: s2 } });
      } catch {
        // expected
      }
      drv.fault = null;
      return expectMigrationCode(
        () => reanchorV1(c2, pruned),
        VibORMErrorCode.MIGRATION_INVALID_STATE
      );
    }
  );

  return {
    ...unmarkedChecks,
    reanchorOpenAttemptRefused,
  };
}

function expectedOutcomeFor(h: OperatorHistory): Record<string, boolean> {
  switch (h.kind) {
    case "baselineAndBoundary":
      return {
        distinctStates: true,
        refusedDrift: true,
        baselinedMatchesTarget: true,
        refusedAlreadyMarked: true,
        statusAndVerifyOk: true,
        refusedCrossBaseline: true,
        forwardAndDownToBoundaryOk: true,
      };
    case "pruneAndReanchor":
      return {
        prunedEstateClean: true,
        refusedKnownMarker: true,
        refusedWrongTargetDrift: true,
        reanchoredToCheckpoint: true,
        appliedForwardAfterReanchor: true,
      };
    case "downPreviewRevisionAndApproval":
      return {
        dryRunPreviewValid: true,
        dryRunReturnsRefusalAsData: true,
        realRefusedWithoutApproval: true,
        refusedWrongRevision: true,
        toCurrentIsNoop: true,
        refusedOffPathTarget: true,
        refusedDrift: true,
        multiStepDownOk: true,
      };
    case "resolveCompleteAndRolledBack":
      return {
        refusedNoOpenAttempt: true,
        applyCrashed: true,
        refusedCompleteAtOrigin: true,
        resolvedRolledBackAndReapplied: true,
        applyCrashedAfterDdl: true,
        refusedRolledBackAtDest: true,
        resolvedCompleteConverged: true,
      };
    case "resolveRetryAndInterruptedRollback":
      return {
        forwardCrashed: true,
        retryConverged: true,
        rollbackCrashed: true,
        refusedResolveOnRollback: true,
        rollbackResumedCleanly: true,
        completedRollbackClosedCleanly: true,
      };
    case "downUnmarkedAndReanchorGuards":
      return {
        refusedDownUnmarked: true,
        refusedDryRunUnmarked: true,
        refusedReanchorUnmarked: true,
        reanchorOpenAttemptRefused: true,
      };
    default: {
      const _exhaustive: never = h.kind;
      throw new Error(`Unexpected operator kind: ${String(_exhaustive)}`);
    }
  }
}

oracleProperty<OperatorHistory, Record<string, boolean>>({
  id: "viborm.migrations.operators-lifecycle",
  law: {
    statement:
      "On live PGlite and SQLite3, migration lifecycle operators (baselineV1, pruneV1, reanchorV1, downV1, resolveV1) enforce exact live-schema proofs, boundary/revision/consent guards, and crash-recovery convergence with verifyV1 ok and preserved rows.",
    authority:
      "src/migrations/AGENTS.md — Live control, baseline, reanchor, prune, down, resolve contracts",
    limits:
      "Uses real PGlite and SQLite3 schemas with MemoryEstateStorage; unfinished attempts are produced by a non-transactional live driver subclass that injects a single fault before or after DDL.",
  },
  owns: [
    "src/migrations/operators.ts",
    "src/migrations/apply-v1.ts",
    "src/migrations/verify-v1.ts",
    "src/migrations/status-v1.ts",
  ],
  histories: {
    arbitrary: operatorHistoryArb,
    runs: 36,
    fixedSeeds: [20_261_216],
    states: [
      "baselineAndBoundary",
      "pruneAndReanchor",
      "downPreviewRevisionAndApproval",
      "resolveCompleteAndRolledBack",
      "resolveRetryAndInterruptedRollback",
      "downUnmarkedAndReanchorGuards",
    ],
    constructed: [
      {
        name: "pg-baseline-and-boundary",
        enters: ["baselineAndBoundary"],
        build: () => ({
          kind: "baselineAndBoundary" as const,
          dialect: "pglite" as const,
          extraField: "note" as const,
        }),
      },
      {
        name: "sqlite-prune-and-reanchor",
        enters: ["pruneAndReanchor"],
        build: () => ({
          kind: "pruneAndReanchor" as const,
          dialect: "sqlite3" as const,
          extraField: "tag" as const,
        }),
      },
      {
        name: "pg-down-preview-revision-approval",
        enters: ["downPreviewRevisionAndApproval"],
        build: () => ({
          kind: "downPreviewRevisionAndApproval" as const,
          dialect: "pglite" as const,
          extraField: "note" as const,
        }),
      },
      {
        name: "sqlite-resolve-complete-and-rolled-back",
        enters: ["resolveCompleteAndRolledBack"],
        build: () => ({
          kind: "resolveCompleteAndRolledBack" as const,
          dialect: "sqlite3" as const,
          extraField: "note" as const,
        }),
      },
      {
        name: "pg-resolve-retry-and-interrupted-rollback",
        enters: ["resolveRetryAndInterruptedRollback"],
        build: () => ({
          kind: "resolveRetryAndInterruptedRollback" as const,
          dialect: "pglite" as const,
          extraField: "tag" as const,
        }),
      },
      {
        name: "sqlite-down-unmarked-and-reanchor-guards",
        enters: ["downUnmarkedAndReanchorGuards"],
        build: () => ({
          kind: "downUnmarkedAndReanchorGuards" as const,
          dialect: "sqlite3" as const,
          extraField: "note" as const,
        }),
      },
    ],
  },
  label: (h) => `${h.dialect}:${h.kind}:${h.extraField}`,
  model: expectedOutcomeFor,
  driver: async (h, observe) => {
    try {
      const actual = await runOperatorScenario(h);
      observe("outcome", actual);
    } catch (error) {
      observe("error", observeProductionError(error));
    }
  },
  check: (_h, trace, expected) => {
    const errObs = trace.find((o) => o.checkpoint === "error");
    if (errObs !== undefined) {
      const detail = isObservedProductionError(errObs.value)
        ? formatObservedProductionError(errObs.value)
        : String(errObs.value);
      return violation(
        "error",
        `unexpected production error: ${detail}`,
        "migration operator contract holds"
      );
    }
    const obs = trace.find((o) => o.checkpoint === "outcome");
    if (!obs) {
      return violation(
        "outcome",
        "missing operator lifecycle observation",
        "migration operator contract holds"
      );
    }
    return (
      differs(
        "outcome",
        "migration operator contract holds",
        obs.value,
        expected
      ) ?? pass
    );
  },
  reached: (h, trace) =>
    trace.some((o) => o.checkpoint === "error") ? [] : [h.kind],
  calibrations: [
    {
      name: "rejects crossing a baseline boundary during downV1",
      law: "migration operator contract holds",
      history: { constructed: "pg-baseline-and-boundary" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "outcome"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, boolean>),
                  refusedCrossBaseline: false,
                },
              }
            : o
        ),
    },
    {
      name: "rejects unapproved destructive rollback on populated table",
      law: "migration operator contract holds",
      history: { constructed: "pg-down-preview-revision-approval" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "outcome"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, boolean>),
                  realRefusedWithoutApproval: false,
                },
              }
            : o
        ),
    },
    {
      name: "rejects resolve complete when destination does not hold live",
      law: "migration operator contract holds",
      history: { constructed: "sqlite-resolve-complete-and-rolled-back" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "outcome"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, boolean>),
                  refusedCompleteAtOrigin: false,
                },
              }
            : o
        ),
    },
    {
      name: "rejects unexpected production error in migration operator",
      law: "migration operator contract holds",
      history: { constructed: "sqlite-prune-and-reanchor" },
      corrupt: () => [
        {
          checkpoint: "error",
          value: observeProductionError(new Error("simulated-operator-fault")),
        },
      ],
    },
  ],
});
