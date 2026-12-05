/**
 * Stepwise migration resume after a lost connection (PlanetScale Neki,
 * PostgreSQL 18.7):
 *
 * When each statement commits alone (Neki's `commitsSchemaChangesAlone`), a
 * transport drop (`08006` broken pipe) can land:
 * - AFTER the DDL committed and BEFORE its post-check (proof) ran — Pyxel's
 *   2026-12-04 production incident (`CREATE INDEX "taskLabelLink_labelId_idx"`
 *   committed, then the `pg_class` post-check lost the pipe);
 * - BEFORE the DDL committed.
 *
 * Here we verify BOTH drop points across every proven step kind (table, index,
 * foreign key, enum value, and column), multi-disconnect resilience,
 * multi-edge route continuation, precise refusal when neither post-check nor
 * pre-check holds, and resuming an open attempt written in the exact 1.12.1
 * ledger/state format.
 */

import { createClient } from "@drivers/pglite";
import { ConnectionError, VibORMErrorCode } from "@errors";
import { createMigrationClient, MemoryEstateStorage } from "@migrations";
import { s } from "@schema";
import { sql } from "@sql";
import { canonicalizeJson } from "@src/migrations/canonical-json";
import { appendLedger, ensureControlTables } from "@src/migrations/control";
import { getMigrationDriver } from "@src/migrations/drivers";
import { loadMigrationGraph } from "@src/migrations/graph";
import type { Sha256 } from "@src/migrations/identity";
import { composeSqlBlob, sliceDispatch } from "@src/migrations/sql-blob";
import {
  encodeStateId,
  encodeTransitionHash,
  eventIdFor,
} from "@src/migrations/v1-parse";
import { encodeDispatchIdentity } from "@src/migrations/v1-parse-dispatch";
import type {
  LedgerEventV1,
  MigrationBooleanCheckV1,
  MigrationDispatchV1,
  MigrationOperationV1,
  MigrationRollbackV1,
  MigrationStateManifestV1,
  MigrationStepV1,
} from "@src/migrations/v1-types";
import { asNeki } from "@tests/fixtures/neki-simulation";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import { beforeAll, describe, expect, it } from "vitest";

const database = openTestPGlite();

interface DropTrap {
  /** Matcher for the DDL statement that arms/triggers the broken-pipe drop. */
  match: (text: string) => boolean;
  /**
   * - `before`: drop immediately BEFORE executing the matched DDL statement.
   * - `after-commit`: let the matched DDL commit, then drop on the NEXT query
   *   (its post-check!).
   */
  when: "before" | "after-commit";
  fired: boolean;
  armed: boolean;
}

let activeTrap: DropTrap | undefined;
const sentSql: string[] = [];

function brokenPipe(): Error {
  return Object.assign(
    new Error("write unix /tmp/.s.PGSQL.5432: write: broken pipe"),
    { code: "08006" }
  );
}

// Wrap `database.query` beneath `asNeki` (configurable so `asNeki` wraps on top)
// to inject exact `08006` transport drops either before a DDL statement or
// right after it commits (on its post-check).
const baseQuery = database.query.bind(database);
Object.defineProperty(database, "query", {
  configurable: true,
  value: async (text: string, params?: unknown[], options?: object) => {
    const trap = activeTrap;
    if (trap && !trap.fired && trap.armed) {
      trap.fired = true;
      trap.armed = false;
      throw brokenPipe();
    }
    if (trap && !trap.fired && trap.match(text)) {
      if (trap.when === "before") {
        trap.fired = true;
        throw brokenPipe();
      }
      // Let the DDL statement run and commit, then arm the drop for the
      // immediately following query (its post-check).
      sentSql.push(text);
      const result = await baseQuery(text, params, options);
      trap.armed = true;
      return result;
    }
    sentSql.push(text);
    return baseQuery(text, params, options);
  },
});

const simulation = asNeki(database);

// Build fresh schema instances per test namespace so model names bind cleanly.
function makeExpandedSchema() {
  const organization = s
    .model({
      id: s.string().id(),
      labels: s.toMany(() => taskLabel),
    })
    .map("organization");
  const taskLabel = s
    .model({
      id: s.string().id(),
      organizationId: s.string(),
      organization: s
        .toOne(() => organization)
        .fields("organizationId")
        .references("id"),
      links: s.toMany(() => taskLabelLink),
    })
    .index(["organizationId"], { name: "taskLabel_organizationId_idx" })
    .map("taskLabel");
  const taskLabelLink = s
    .model({
      id: s.string().id(),
      taskId: s.string(),
      labelId: s.string(),
      task: s
        .toOne(() => task)
        .fields("taskId")
        .references("id"),
      label: s
        .toOne(() => taskLabel)
        .fields("labelId")
        .references("id"),
    })
    .index(["labelId"], { name: "taskLabelLink_labelId_idx" })
    .index(["taskId"], { name: "taskLabelLink_taskId_idx" })
    .map("taskLabelLink");
  const task = s
    .model({
      id: s.string().id(),
      title: s.string(),
      priority: s
        .enum(["low", "medium", "urgent"])
        .default("low")
        .map("task_priority"),
      notes: s.string().nullable(),
      labelLinks: s.toMany(() => taskLabelLink),
    })
    .map("task");
  return { organization, task, taskLabel, taskLabelLink };
}

function makeBaseSchema() {
  const organization = s.model({ id: s.string().id() }).map("organization");
  const task = s
    .model({
      id: s.string().id(),
      title: s.string(),
      priority: s.enum(["low", "medium"]).default("low").map("task_priority"),
    })
    .map("task");
  return { organization, task };
}

function makeFollowupSchema() {
  const expanded = makeExpandedSchema();
  const taskCycle = s
    .model({
      id: s.string().id(),
      name: s.string(),
    })
    .map("taskCycle");
  return { ...expanded, taskCycle };
}

describe("stepwise apply resumes after a lost connection on Neki", () => {
  beforeAll(() => {
    simulation.enabled = true;
    simulation.taint = true;
  });

  const stepCases: ReadonlyArray<readonly [string, (text: string) => boolean]> =
    [
      [
        "table",
        (text) =>
          text.startsWith("CREATE TABLE") && text.includes('."taskLabel"'),
      ],
      [
        "index",
        (text) => text.includes('CREATE INDEX "taskLabelLink_labelId_idx"'),
      ],
      [
        "FK",
        (text) => text.includes('ADD CONSTRAINT "taskLabelLink_labelId_fkey"'),
      ],
      ["enum value", (text) => text.includes("ADD VALUE 'urgent'")],
      ["column", (text) => text.includes('ADD COLUMN "notes"')],
    ];

  for (const when of ["after-commit", "before"] as const) {
    it.each(
      stepCases
    )(`resumes cleanly when the connection drops ${when} for a %s step with no duplicate DDL`, async (label, match) => {
      const namespace = `drop_${when.replace("-", "_")}_${label.replace(" ", "_")}`;
      await database.exec(`CREATE SCHEMA "${namespace}"`);
      const storage = new MemoryEstateStorage();
      const clientAt = (schema: Record<string, any>) =>
        createMigrationClient(
          createClient({ client: database, schema, namespace }),
          { storage }
        );

      const base = clientAt(makeBaseSchema());
      const v1 = (await base.generate({ name: "base" })).stateId!;
      await base.apply();

      const next = clientAt(makeExpandedSchema());
      const v2 = (await next.generate({ name: "expand" })).stateId!;

      activeTrap = { match, when, fired: false, armed: false };
      sentSql.length = 0;
      try {
        await expect(next.apply()).rejects.toBeInstanceOf(ConnectionError);
      } finally {
        expect(activeTrap.fired).toBe(true);
        activeTrap = undefined;
      }

      // Attempt stays open at origin v1.
      const stopped = await next.status();
      expect(stopped.unfinished).toBe(true);
      expect(stopped.marker?.stateId).toBe(v1);

      // Next apply resumes and reaches v2 without duplicating committed DDL.
      sentSql.length = 0;
      const resumed = await next.apply();
      expect(resumed).toMatchObject({ outcome: "applied", path: [v2] });

      const ddlExecutionsOnResume = sentSql.filter(match);
      if (when === "after-commit") {
        // The DDL already committed before the drop: post-check proves it,
        // so it must NOT be sent again.
        expect(ddlExecutionsOnResume).toEqual([]);
      } else {
        // The DDL never committed before the drop: pre-check proves origin,
        // so it runs exactly once.
        expect(ddlExecutionsOnResume).toHaveLength(1);
      }

      const done = await next.status();
      expect(done.unfinished).toBe(false);
      expect(done.marker?.stateId).toBe(v2);
      await expect(next.verify()).resolves.toEqual({ ok: true });
      expect(simulation.refusals).toEqual([]);
    });
  }

  it("survives two consecutive lost connections in the same edge without a ledger gap, then continues onto the next state in the route", async () => {
    const namespace = "drop_multi_and_route";
    await database.exec(`CREATE SCHEMA "${namespace}"`);
    const storage = new MemoryEstateStorage();
    const clientAt = (schema: Record<string, any>) =>
      createMigrationClient(
        createClient({ client: database, schema, namespace }),
        { storage }
      );

    const base = clientAt(makeBaseSchema());
    await base.generate({ name: "base" });
    await base.apply();

    const v2 = (await clientAt(makeExpandedSchema()).generate({ name: "v2" }))
      .stateId!;
    const v3Client = clientAt(makeFollowupSchema());
    const v3 = (await v3Client.generate({ name: "v3" })).stateId!;

    // Drop #1: after CREATE INDEX "taskLabelLink_labelId_idx" commits, before post-check.
    activeTrap = {
      match: (text) =>
        text.includes('CREATE INDEX "taskLabelLink_labelId_idx"'),
      when: "after-commit",
      fired: false,
      armed: false,
    };
    await expect(v3Client.apply()).rejects.toBeInstanceOf(ConnectionError);
    expect(activeTrap.fired).toBe(true);

    // Drop #2 (on resume #1): step #1 was proven-skipped & recorded committed;
    // drop again after ADD CONSTRAINT "taskLabelLink_labelId_fkey" commits!
    activeTrap = {
      match: (text) =>
        text.includes('ADD CONSTRAINT "taskLabelLink_labelId_fkey"'),
      when: "after-commit",
      fired: false,
      armed: false,
    };
    await expect(v3Client.apply()).rejects.toBeInstanceOf(ConnectionError);
    expect(activeTrap.fired).toBe(true);
    activeTrap = undefined;

    // Resume #2: finishes v2 with no non-contiguous ledger error and continues directly onto v3.
    sentSql.length = 0;
    const final = await v3Client.apply();
    expect(final).toMatchObject({ outcome: "applied", path: [v2, v3] });
    expect(
      sentSql.filter((text) =>
        text.includes('CREATE INDEX "taskLabelLink_labelId_idx"')
      )
    ).toEqual([]);
    expect(
      sentSql.filter((text) =>
        text.includes('ADD CONSTRAINT "taskLabelLink_labelId_fkey"')
      )
    ).toEqual([]);

    const done = await v3Client.status();
    expect(done.unfinished).toBe(false);
    expect(done.marker?.stateId).toBe(v3);
    await expect(v3Client.verify()).resolves.toEqual({ ok: true });
    expect(simulation.refusals).toEqual([]);
  });

  it("refuses precisely (V11009) when a resumed proven step is neither at origin nor destination", async () => {
    const namespace = "drop_neither_origin_nor_dest";
    await database.exec(`CREATE SCHEMA "${namespace}"`);
    const storage = new MemoryEstateStorage();
    const clientAt = (schema: Record<string, any>) =>
      createMigrationClient(
        createClient({ client: database, schema, namespace }),
        { storage }
      );

    const base = clientAt(makeBaseSchema());
    await base.generate({ name: "base" });
    await base.apply();

    const next = clientAt(makeExpandedSchema());
    await next.generate({ name: "expand" });

    // Drop before CREATE INDEX "taskLabelLink_labelId_idx" runs.
    activeTrap = {
      match: (text) =>
        text.includes('CREATE INDEX "taskLabelLink_labelId_idx"'),
      when: "before",
      fired: false,
      armed: false,
    };
    await expect(next.apply()).rejects.toBeInstanceOf(ConnectionError);
    activeTrap = undefined;

    // Corrupt the index slot to an INVALID index (neither valid post-check nor absent pre-check).
    await database.exec(
      `CREATE INDEX "taskLabelLink_labelId_idx" ON "${namespace}"."taskLabelLink" ("labelId")`
    );
    await database.exec(
      `UPDATE pg_catalog.pg_index SET indisvalid = false WHERE indexrelid = '"${namespace}"."taskLabelLink_labelId_idx"'::regclass`
    );

    sentSql.length = 0;
    await expect(next.apply()).rejects.toMatchObject({
      code: VibORMErrorCode.MIGRATION_INVALID_STATE,
      message: expect.stringContaining("neither at origin nor destination"),
    });
    expect(
      sentSql.filter((text) =>
        text.includes('CREATE INDEX "taskLabelLink_labelId_idx"')
      )
    ).toEqual([]);
  });

  it("resumes an open stepwise attempt written in the exact 1.12.1 ledger and manifest format", async () => {
    // Reproduces Pyxel's exact 2026-12-04 production state:
    // - 1.12.1 generated the state manifest (so createEnum & addForeignKey steps
    //   were stored as `retry: "opaque"` while createTable & createIndex were
    //   stored as `retry: "proven"`).
    // - 1.12.1 ran the prefix, wrote `started` + `step-confirmed` ("committed")
    //   for each completed step, committed `CREATE INDEX "taskLabelLink_labelId_idx"`,
    //   then lost the connection during its `pg_class` post-check (so that step
    //   has NO `step-confirmed` row in `_viborm_migration_log`).
    const namespace = "neki_1_12_1_compat";
    await database.exec(`CREATE SCHEMA "${namespace}"`);
    const storage = new MemoryEstateStorage();
    const clientAt = (schema: Record<string, any>) =>
      createMigrationClient(
        createClient({ client: database, schema, namespace }),
        { storage }
      );

    const base = clientAt(makeBaseSchema());
    const v1 = (await base.generate({ name: "tasks" })).stateId!;
    await base.apply();

    const nextSchema = makeExpandedSchema();
    const nextClient = clientAt(nextSchema);
    const v2Original = (
      await nextClient.generate({ name: "task-planning-and-subtasks" })
    ).stateId!;

    // Rewrite the stored v2 state manifest + SQL blob to match 1.12.1's compiled
    // step classification: strip probes from addForeignKey / alterEnum / createEnum
    // / createTable-FK steps so they are `retry: "opaque"` just as 1.12.1 produced
    // them, keeping createTable / createIndex / addColumn as `retry: "proven"`.
    const rawManifest = JSON.parse(
      new TextDecoder().decode((await storage.readState(v2Original))!)
    ) as MigrationStateManifestV1;
    const origSql = (await storage.readSql(rawManifest.sqlHash))!;
    const parent = rawManifest.parents[0]!;
    const stripProbes = (op: MigrationOperationV1): MigrationOperationV1 => {
      if (
        op.id.startsWith("addForeignKey:") ||
        op.id.startsWith("alterEnum:") ||
        op.id.startsWith("createEnum:")
      ) {
        return {
          ...op,
          steps: op.steps.map((step) => ({
            retry: "opaque" as const,
            execute: step.execute,
          })),
        };
      }
      if (op.id.startsWith("createTable:")) {
        return {
          ...op,
          steps: op.steps.map((step) =>
            sliceDispatch(origSql, step.execute).includes("ADD CONSTRAINT")
              ? { retry: "opaque" as const, execute: step.execute }
              : step
          ),
        };
      }
      return op;
    };
    const strippedForward = parent.operations.map(stripProbes);
    const strippedRollback: MigrationRollbackV1 =
      parent.rollback.kind === "schema"
        ? {
            kind: "schema",
            operations: parent.rollback.operations.map(stripProbes),
          }
        : parent.rollback;

    // Collect every kept dispatch in order and repack a gap-free SQL blob.
    const fragments: string[] = [];
    const dispatchSlots = new Map<string, number>();
    const registerDispatch = (d: MigrationDispatchV1): number => {
      const existing = dispatchSlots.get(d.dispatchId);
      if (existing !== undefined) return existing;
      const idx = fragments.length;
      fragments.push(sliceDispatch(origSql, d));
      dispatchSlots.set(d.dispatchId, idx);
      return idx;
    };
    const registerChecks = (checks: readonly MigrationBooleanCheckV1[]) => {
      for (const check of checks) registerDispatch(check.query);
    };
    const registerOps = (ops: readonly MigrationOperationV1[]) => {
      for (const op of ops) {
        for (const step of op.steps) {
          if (step.retry === "proven") {
            registerDispatch(step.precheck.query);
            registerDispatch(step.execute);
            registerDispatch(step.postcheck.query);
          } else {
            registerDispatch(step.execute);
          }
        }
      }
    };
    registerChecks(parent.originChecks);
    registerOps(strippedForward);
    if (
      strippedRollback.kind === "schema" ||
      strippedRollback.kind === "manual"
    ) {
      registerOps(strippedRollback.operations);
    }
    registerChecks(rawManifest.destinationChecks);

    const repacked = composeSqlBlob(fragments);
    const rawSql = repacked.bytes;
    const remapDispatch = (d: MigrationDispatchV1): MigrationDispatchV1 => {
      const range = repacked.ranges[dispatchSlots.get(d.dispatchId)!]!;
      return {
        sqlHash: repacked.sqlHash,
        offset: range.offset,
        length: range.length,
        parameters: d.parameters,
        dispatchId: encodeDispatchIdentity(
          repacked.sqlHash,
          range.offset,
          range.length,
          d.parameters
        ),
      };
    };
    const remapCheck = (
      c: MigrationBooleanCheckV1
    ): MigrationBooleanCheckV1 => ({
      ...c,
      query: remapDispatch(c.query),
    });
    const remapStep = (step: MigrationStepV1): MigrationStepV1 =>
      step.retry === "proven"
        ? {
            retry: "proven",
            precheck: remapCheck(step.precheck),
            execute: remapDispatch(step.execute),
            postcheck: remapCheck(step.postcheck),
          }
        : { retry: "opaque", execute: remapDispatch(step.execute) };
    const remapOps = (ops: readonly MigrationOperationV1[]) =>
      ops.map((op) => ({ ...op, steps: op.steps.map(remapStep) }));

    const v112Operations = remapOps(strippedForward);
    const v112Rollback: MigrationRollbackV1 =
      strippedRollback.kind === "schema"
        ? { kind: "schema", operations: remapOps(strippedRollback.operations) }
        : strippedRollback.kind === "manual"
          ? {
              ...strippedRollback,
              operations: remapOps(strippedRollback.operations),
            }
          : strippedRollback;

    const parentBody = {
      fromState: parent.fromState,
      originChecks: parent.originChecks.map(remapCheck),
      requestedForwardBoundary: parent.requestedForwardBoundary,
      operations: v112Operations,
      rollback: v112Rollback,
    };
    const transitionHash = encodeTransitionHash(parentBody);
    const { stateId: _ignored, ...restManifest } = rawManifest;
    const manifestBody = {
      ...restManifest,
      sqlHash: repacked.sqlHash,
      destinationChecks: rawManifest.destinationChecks.map(remapCheck),
      parents: [{ ...parentBody, transitionHash }],
    };
    const v2 = encodeStateId(manifestBody);
    const v112Manifest: MigrationStateManifestV1 = {
      ...manifestBody,
      stateId: v2,
    };

    // Publish a clean MemoryEstateStorage holding estate.json, v1, and the 1.12.1-shaped v2.
    const legacyStorage = new MemoryEstateStorage();
    await legacyStorage.publishEstate((await storage.readEstate())!);
    for (const hash of await storage.listSnapshots()) {
      await legacyStorage.publishSnapshot(
        hash,
        (await storage.readSnapshot(hash))!
      );
    }
    for (const hash of await storage.listSql()) {
      if (hash === rawManifest.sqlHash) continue;
      await legacyStorage.publishSql(hash, (await storage.readSql(hash))!);
    }
    await legacyStorage.publishSql(repacked.sqlHash, repacked.bytes);
    await legacyStorage.publishState(v1, (await storage.readState(v1))!);
    await legacyStorage.publishState(v2, canonicalizeJson(v112Manifest));

    const graph = await loadMigrationGraph(legacyStorage);
    const liveDriver = createClient({
      client: database,
      schema: nextSchema,
      namespace,
    }).$driver;
    const command = getMigrationDriver(liveDriver);
    await ensureControlTables(liveDriver, command);

    // Execute every step BEFORE `CREATE INDEX "taskLabelLink_labelId_idx"`,
    // recording 1.12.1-format `started` + `step-confirmed` events in `_viborm_migration_log`,
    // then execute `CREATE INDEX "taskLabelLink_labelId_idx"` WITHOUT recording
    // its `step-confirmed` event (simulating the 08006 broken pipe on post-check).
    const attemptId = "a".repeat(64) as Sha256;
    const mkEvent = (
      fields: Omit<
        LedgerEventV1,
        | "format"
        | "eventId"
        | "toolVersion"
        | "startedAt"
        | "finishedAt"
        | "failure"
      > & { open?: boolean }
    ): LedgerEventV1 => {
      const { open = false, ...rest } = fields;
      const startedAt = "2026-12-04T22:29:10.000Z";
      const body = {
        format: "1" as const,
        ...rest,
        startedAt,
        finishedAt: open ? null : startedAt,
        toolVersion: "v1",
        failure: null,
      };
      return { ...body, eventId: eventIdFor(body) };
    };

    const seed = {
      attemptId,
      estateHash: graph.estateHash,
      snapshotHash: v112Manifest.snapshotHash,
      sqlHash: v112Manifest.sqlHash,
      fromState: v1,
      toState: v2,
      transitionHash,
      direction: "forward" as const,
    };

    await appendLedger(
      liveDriver,
      command,
      mkEvent({
        ...seed,
        kind: "started",
        effectState: "none",
        operationId: null,
        dispatchId: null,
        open: true,
      })
    );

    let stoppedAtIndex = false;
    for (const op of v112Operations) {
      for (const step of op.steps) {
        const statement = sliceDispatch(rawSql, step.execute);
        if (statement.includes('CREATE INDEX "taskLabelLink_labelId_idx"')) {
          // Committed on server, then post-check dropped — NO step-confirmed written!
          await database.exec(statement);
          stoppedAtIndex = true;
          break;
        }
        if (step.retry === "opaque") {
          await appendLedger(
            liveDriver,
            command,
            mkEvent({
              ...seed,
              kind: "step-confirmed",
              effectState: "none",
              operationId: op.id,
              dispatchId: step.execute.dispatchId,
            })
          );
        }
        await database.exec(statement);
        await appendLedger(
          liveDriver,
          command,
          mkEvent({
            ...seed,
            kind: "step-confirmed",
            effectState: "committed",
            operationId: op.id,
            dispatchId: step.execute.dispatchId,
          })
        );
      }
      if (stoppedAtIndex) break;
    }
    expect(stoppedAtIndex).toBe(true);

    // Verify 1.16.1 sees the 1.12.1 attempt as unfinished at marker v1.
    const legacyClient = createMigrationClient(
      createClient({ client: database, schema: nextSchema, namespace }),
      { storage: legacyStorage }
    );
    const before = await legacyClient.status();
    expect(before.unfinished).toBe(true);
    expect(before.marker?.stateId).toBe(v1);

    // Now run 1.16.1 apply(): must skip CREATE INDEX "taskLabelLink_labelId_idx"
    // via post-check, run taskLabelLink_taskId_idx and the opaque FKs, and reach v2!
    sentSql.length = 0;
    const result = await legacyClient.apply({ to: { id: v2 } });
    expect(result).toMatchObject({ outcome: "applied", path: [v2] });
    expect(
      sentSql.filter((text) =>
        text.includes('CREATE INDEX "taskLabelLink_labelId_idx"')
      )
    ).toEqual([]);
    expect(
      sentSql.filter((text) =>
        text.includes('CREATE INDEX "taskLabelLink_taskId_idx"')
      )
    ).toHaveLength(1);

    const after = await legacyClient.status();
    expect(after.unfinished).toBe(false);
    expect(after.marker?.stateId).toBe(v2);
    await expect(legacyClient.verify()).resolves.toEqual({ ok: true });
    expect(simulation.refusals).toEqual([]);
  });

  it("re-runs origin checks on retry when a stepwise attempt failed before any step ran", async () => {
    const namespace = "origin_retry";
    await database.exec(`CREATE SCHEMA "${namespace}"`);
    const schema = makeBaseSchema();
    const storage = new MemoryEstateStorage();
    const client = createMigrationClient(
      createClient({ client: database, schema, namespace }),
      { storage }
    );

    const init = await client.generate({ name: "init" });
    await client.apply({ to: { id: init.stateId! } });

    const manual = await client.generate({
      name: "guarded-cleanup",
      manualMigration: {
        transitions: [
          {
            from: init.stateId!,
            execution: "stepwise",
            originChecks: [
              {
                kind: "trusted-read",
                query: sql.raw(
                  `SELECT EXISTS (SELECT 1 FROM "${namespace}"."organization" WHERE "id" = 'ready') AS ok`
                ),
                equals: true,
              },
            ],
            up: [
              sql.raw(
                `INSERT INTO "${namespace}"."organization" ("id") VALUES ('done')`
              ),
            ],
            rollback: { kind: "irreversible", reason: "test" },
          },
        ],
        destinationChecks: [
          {
            kind: "trusted-read",
            query: sql.raw(
              `SELECT EXISTS (SELECT 1 FROM "${namespace}"."organization" WHERE "id" = 'done') AS ok`
            ),
            equals: true,
          },
        ],
      },
    });

    // First attempt fails the origin check and leaves an open attempt with 0 steps completed.
    await expect(
      client.apply({ to: { id: manual.stateId! } })
    ).rejects.toMatchObject({
      code: VibORMErrorCode.MIGRATION_DRIFT,
      message: expect.stringContaining("Origin checks failed"),
    });
    // Retrying while the precondition is still false MUST re-run the origin check and refuse.
    await expect(
      client.apply({ to: { id: manual.stateId! } })
    ).rejects.toMatchObject({
      code: VibORMErrorCode.MIGRATION_DRIFT,
      message: expect.stringContaining("Origin checks failed"),
    });
    const rowsBefore = await database.query<{ id: string }>(
      `SELECT "id" FROM "${namespace}"."organization" WHERE "id" = 'done'`
    );
    expect(rowsBefore.rows).toEqual([]);

    // Satisfy the precondition: retrying apply() now passes the origin check and commits.
    await database.exec(
      `INSERT INTO "${namespace}"."organization" ("id") VALUES ('ready')`
    );
    const applied = await client.apply({ to: { id: manual.stateId! } });
    expect(applied).toMatchObject({
      outcome: "applied",
      path: [manual.stateId!],
    });
    const rowsAfter = await database.query<{ id: string }>(
      `SELECT "id" FROM "${namespace}"."organization" WHERE "id" = 'done'`
    );
    expect(rowsAfter.rows).toEqual([{ id: "done" }]);
  });
});
