import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import { ValidationError } from "@errors";
import { createMigrationClient } from "@migrations";
import { introspectSchema } from "@migrations/introspect";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import type { Schema } from "@schema/hydration";
import {
  attachFieldSchemas,
  parseSchema,
  SCHEMA_DOCUMENT_VERSION,
  serializeSchema,
} from "@schema/json";
import type { AnyModel } from "@schema/model";
import type { ModelShape } from "@schema/model/helper";
import { SchemaValidationError } from "@schema/validation";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import { v } from "@validation";
import fc from "fast-check";
import { beforeAll } from "vitest";

/**
 * Oracle Suite — Migrations `pushV1` <-> `introspectSchema` <-> `viborm/schema/json` Roundtrip.
 *
 * Covers:
 * 1. Property-based randomized rich schema generator (scalars, nullability,
 *    defaults, composite PKs, composite uniques, single/composite indexes,
 *    simple & composite FKs with referential actions, and PostgreSQL enums):
 *    `pushV1` (Schema A -> DB1) -> `introspectSchema(db1)` (doc1, 0 drift) ->
 *    canonical idempotence `serializeSchema(parseSchema(doc1, { validate: true })) === doc1` ->
 *    `pushV1` (Schema B -> fresh DB2) -> `introspectSchema(db2)` (doc2 === doc1, 0 drift) ->
 *    `createMigrationClient(db2Client).push({ dryRun: true })` === noop (0 operations)
 *    across live PGlite (1 shared instance, isolated namespaces) and SQLite3.
 * 2. Pure canonical JSON roundtrip for schemas with views (`s.view`), enums,
 *    composite FKs, and indexes; `--light` document contract & `V11009` push
 *    refusal; and strict `ValidationError` (`J0xx`) vs `SchemaValidationError`
 *    (`M0xx`/`R0xx`/`P0xx`) refusals on malformed or semantically invalid documents.
 */

type Dialect = "pglite" | "sqlite3";

let pgliteInstance: ReturnType<typeof openTestPGlite>;
let nsSeq = 0;

beforeAll(() => {
  pgliteInstance = openTestPGlite();
});

async function withIsolatedPair<T>(
  dialect: Dialect,
  fn: (
    db1: PGliteDriver | SQLite3Driver,
    db2: PGliteDriver | SQLite3Driver,
    namespace: string
  ) => Promise<T>
): Promise<T> {
  if (dialect === "sqlite3") {
    const d1 = new SQLite3Driver();
    const d2 = new SQLite3Driver();
    try {
      return await fn(d1, d2, "main");
    } finally {
      await d1.disconnect();
      await d2.disconnect();
    }
  }
  nsSeq += 1;
  const ns1 = `pull_rt_${nsSeq}_a`;
  const ns2 = `pull_rt_${nsSeq}_b`;
  await pgliteInstance.exec(`CREATE SCHEMA "${ns1}"; CREATE SCHEMA "${ns2}";`);
  const d1 = new PGliteDriver({ client: pgliteInstance, namespace: ns1 });
  const d2 = new PGliteDriver({ client: pgliteInstance, namespace: ns2 });
  try {
    return await fn(d1, d2, ns1);
  } finally {
    await pgliteInstance.exec(
      `DROP SCHEMA IF EXISTS "${ns1}" CASCADE; DROP SCHEMA IF EXISTS "${ns2}" CASCADE;`
    );
  }
}

// =============================================================================
// 1. Live `pushV1` -> `introspectSchema` -> `parseSchema` -> `pushV1` Roundtrip
// =============================================================================

type ScalarKind =
  | "string"
  | "int"
  | "float"
  | "boolean"
  | "dateTime"
  | "bigInt"
  | "decimal"
  | "json"
  | "blob";

interface ExtraColSpec {
  readonly kind: ScalarKind;
  readonly nullable: boolean;
  readonly withDefault: boolean;
}

interface GeneratedSchemaSpec {
  readonly compositeParentPk: boolean;
  readonly fkOnDelete: "cascade" | "restrict" | "setNull";
  readonly withUniquePair: boolean;
  readonly withCompositeIndex: boolean;
  readonly withEnumField: boolean;
  readonly withJunction: boolean;
  readonly parentCols: readonly ExtraColSpec[];
  readonly childCols: readonly ExtraColSpec[];
}

const extraColArb: fc.Arbitrary<ExtraColSpec> = fc.record({
  kind: fc.constantFrom<ScalarKind>(
    "string",
    "int",
    "float",
    "boolean",
    "dateTime",
    "bigInt",
    "decimal",
    "json",
    "blob"
  ),
  nullable: fc.boolean(),
  withDefault: fc.boolean(),
});

const schemaSpecArb: fc.Arbitrary<GeneratedSchemaSpec> = fc.record({
  compositeParentPk: fc.boolean(),
  fkOnDelete: fc.constantFrom<"cascade" | "restrict" | "setNull">(
    "cascade",
    "restrict",
    "setNull"
  ),
  withUniquePair: fc.boolean(),
  withCompositeIndex: fc.boolean(),
  withEnumField: fc.boolean(),
  withJunction: fc.boolean(),
  parentCols: fc.array(extraColArb, { minLength: 1, maxLength: 3 }),
  childCols: fc.array(extraColArb, { minLength: 1, maxLength: 2 }),
});

function buildScalar(spec: ExtraColSpec) {
  switch (spec.kind) {
    case "string": {
      const base = s.string();
      if (spec.nullable) return base.nullable();
      return spec.withDefault ? base.default("hello") : base;
    }
    case "int": {
      const base = s.int();
      if (spec.nullable) return base.nullable();
      return spec.withDefault ? base.default(42) : base;
    }
    case "float": {
      const base = s.number();
      if (spec.nullable) return base.nullable();
      return spec.withDefault ? base.default(1.5) : base;
    }
    case "boolean": {
      const base = s.boolean();
      if (spec.nullable) return base.nullable();
      return spec.withDefault ? base.default(true) : base;
    }
    case "dateTime": {
      const base = s.dateTime();
      return spec.nullable ? base.nullable() : base;
    }
    case "bigInt": {
      const base = s.bigInt();
      return spec.nullable ? base.nullable() : base;
    }
    case "decimal": {
      const base = s.decimal({ precision: 10, scale: 2 });
      return spec.nullable ? base.nullable() : base;
    }
    case "json": {
      const base = s.json();
      return spec.nullable ? base.nullable() : base;
    }
    case "blob": {
      const base = s.blob();
      return spec.nullable ? base.nullable() : base;
    }
    default: {
      const exhaustive: never = spec.kind;
      return exhaustive;
    }
  }
}

function materializeSchema(
  spec: GeneratedSchemaSpec,
  dialect: Dialect
): Schema {
  const statusEnum = s
    .enum(["draft", "published", "archived"])
    .name("item_status");

  // Build parent fields
  const parentFields: ModelShape = spec.compositeParentPk
    ? {
        tenantId: s.string(),
        code: s.string(),
        slug: s.string(),
      }
    : {
        id: s.string().id(),
        code: s.string(),
        slug: s.string(),
      };

  if (spec.withEnumField && dialect === "pglite") {
    parentFields.status = statusEnum.default("draft");
  }
  for (const [i, col] of spec.parentCols.entries()) {
    parentFields[`pcol${i}`] = buildScalar(col);
  }

  // Child fields & FK
  const fkNullable = spec.fkOnDelete === "setNull";
  const childFields: ModelShape = {
    id: s.string().id(),
    tag: s.string(),
  };
  if (spec.compositeParentPk) {
    childFields.parentTenantId = fkNullable
      ? s.string().nullable()
      : s.string();
    childFields.parentCode = fkNullable ? s.string().nullable() : s.string();
  } else {
    childFields.parentId = fkNullable ? s.string().nullable() : s.string();
  }
  for (const [i, col] of spec.childCols.entries()) {
    childFields[`ccol${i}`] = buildScalar(col);
  }

  let childModel!: AnyModel;
  let parentModel!: AnyModel;
  let labelModel!: AnyModel;

  parentFields.children = s.toMany(() => childModel);
  childFields.parent = spec.compositeParentPk
    ? s
        .toOne(() => parentModel)
        .fields("parentTenantId", "parentCode")
        .references("tenantId", "code")
        .onDelete(spec.fkOnDelete)
    : s
        .toOne(() => parentModel)
        .fields("parentId")
        .references("id")
        .onDelete(spec.fkOnDelete);
  if (spec.withJunction) {
    childFields.labels = s.toMany(() => labelModel);
  }

  let p: AnyModel = s.model(parentFields);
  if (spec.compositeParentPk) {
    p = Reflect.apply(p.id, p, [["tenantId", "code"]]) as AnyModel;
  }
  if (spec.withUniquePair) {
    p = Reflect.apply(p.unique, p, [["code", "slug"]]) as AnyModel;
  }
  if (spec.withCompositeIndex) {
    p = Reflect.apply(p.index, p, [["slug", "code"]]) as AnyModel;
  }
  parentModel = p;

  let c: AnyModel = s.model(childFields);
  if (spec.withCompositeIndex) {
    c = Reflect.apply(c.index, c, [["tag"]]) as AnyModel;
  }
  childModel = c;

  if (spec.withJunction) {
    labelModel = s.model({
      id: s.string().id(),
      title: s.string().unique(),
      children: s.toMany(() => childModel),
    });
    // Both endpoints need their exact mixed-case physical names in junction FKs.
    return {
      parent: parentModel,
      childItem: childModel,
      itemLabel: labelModel,
    };
  }

  return { parent: parentModel, child: childModel };
}

interface RoundtripReport {
  readonly doc1DriftCount: number;
  readonly doc1CanonicalIdempotent: boolean;
  readonly doc2DriftCount: number;
  readonly doc1EqualsDoc2: boolean;
  readonly docDiff: string | null;
  readonly db2DryRunOutcome: string;
  readonly db2DryRunOpsCount: number;
}

const EXPECTED_CLEAN_ROUNDTRIP: RoundtripReport = {
  doc1DriftCount: 0,
  doc1CanonicalIdempotent: true,
  doc2DriftCount: 0,
  doc1EqualsDoc2: true,
  docDiff: null,
  db2DryRunOutcome: "noop",
  db2DryRunOpsCount: 0,
};

oracleProperty<GeneratedSchemaSpec, RoundtripReport>({
  id: "viborm.migrations.pull-json-roundtrip-live",
  law: {
    statement:
      "For any rich generated schema (scalars, nullables, defaults, composite PKs/uniques/indexes/FKs, referential actions, and PG enums), pushV1 -> introspectSchema -> parseSchema({ validate: true }) -> pushV1 onto a fresh database yields zero drift warnings, canonical JSON idempotence, identical re-introspected documents, and a noop dryRun push across both PGlite and SQLite3.",
    authority:
      "docs/content/docs/schema/introspect.mdx — What it returns, PostgreSQL, SQLite; docs/content/docs/schema/json.mdx — The canonical form",
    limits:
      "Drift-free push is conditional on a representable catalog. Identical documents across fresh databases are a differential check within each dialect. Enums are exercised on PGlite (PostgreSQL native CREATE TYPE); SQLite3 has no native enum catalog type. Views are verified in the companion pure canonical roundtrip oracle.",
  },
  owns: [
    "src/migrations/serializer.ts",
    "src/migrations/introspect/translate.ts",
    "src/schema/json/interpret.ts",
    "src/schema/json/serialize.ts",
  ],
  histories: {
    fixed: [
      {
        name: "composite-pk-composite-fk-setnull-unique-index-enum",
        history: {
          compositeParentPk: true,
          fkOnDelete: "setNull",
          withUniquePair: true,
          withCompositeIndex: true,
          withEnumField: true,
          withJunction: true,
          parentCols: [
            { kind: "decimal", nullable: false, withDefault: false },
            { kind: "boolean", nullable: false, withDefault: true },
            { kind: "json", nullable: true, withDefault: false },
          ],
          childCols: [
            { kind: "dateTime", nullable: true, withDefault: false },
            { kind: "bigInt", nullable: false, withDefault: false },
          ],
        },
      },
      {
        name: "simple-pk-fk-cascade-all-default-scalars",
        history: {
          compositeParentPk: false,
          fkOnDelete: "cascade",
          withUniquePair: true,
          withCompositeIndex: true,
          withEnumField: false,
          withJunction: false,
          parentCols: [
            { kind: "string", nullable: false, withDefault: true },
            { kind: "int", nullable: false, withDefault: true },
            { kind: "float", nullable: false, withDefault: true },
          ],
          childCols: [{ kind: "blob", nullable: true, withDefault: false }],
        },
      },
    ],
    arbitrary: schemaSpecArb,
    fixedSeeds: [20_261_208],
    runs: 8,
    bases: 2,
    states: [
      "compositePkAndFkRoundtripped",
      "pgEnumAndJunctionRoundtripped",
      "uniqueAndCompositeIndexRoundtripped",
      "setNullFkRoundtripped",
      "cascadeOrRestrictFkRoundtripped",
    ],
    constructed: [
      {
        name: "composite-pk-enum-junction-setnull",
        enters: [
          "compositePkAndFkRoundtripped",
          "pgEnumAndJunctionRoundtripped",
          "uniqueAndCompositeIndexRoundtripped",
          "setNullFkRoundtripped",
        ],
        build: (base) => ({
          ...base,
          compositeParentPk: true,
          fkOnDelete: "setNull",
          withUniquePair: true,
          withCompositeIndex: true,
          withEnumField: true,
          withJunction: true,
        }),
      },
      {
        name: "simple-pk-cascade-fk",
        enters: ["cascadeOrRestrictFkRoundtripped"],
        build: (base) => ({
          ...base,
          compositeParentPk: false,
          fkOnDelete: "cascade",
        }),
      },
    ],
  },
  reached: (spec, trace) => {
    const pg = trace.find((o) => o.checkpoint === "pglite")?.value as
      | RoundtripReport
      | undefined;
    const sq = trace.find((o) => o.checkpoint === "sqlite3")?.value as
      | RoundtripReport
      | undefined;
    const isClean = (r: RoundtripReport | undefined) =>
      r !== undefined &&
      r.doc1DriftCount === 0 &&
      r.doc2DriftCount === 0 &&
      r.doc1CanonicalIdempotent &&
      r.doc1EqualsDoc2 &&
      r.db2DryRunOpsCount === 0;
    if (!(isClean(pg) && isClean(sq))) return [];
    const out: string[] = [];
    if (spec.compositeParentPk) out.push("compositePkAndFkRoundtripped");
    if (spec.withEnumField && spec.withJunction) {
      out.push("pgEnumAndJunctionRoundtripped");
    }
    if (spec.withUniquePair && spec.withCompositeIndex) {
      out.push("uniqueAndCompositeIndexRoundtripped");
    }
    if (spec.fkOnDelete === "setNull") out.push("setNullFkRoundtripped");
    if (spec.fkOnDelete === "cascade" || spec.fkOnDelete === "restrict") {
      out.push("cascadeOrRestrictFkRoundtripped");
    }
    return out;
  },
  model: () => EXPECTED_CLEAN_ROUNDTRIP,
  driver: async (spec, observe) => {
    try {
      for (const dialect of ["pglite", "sqlite3"] as const) {
        const report = await withIsolatedPair(dialect, async (d1, d2) => {
          const schemaA = materializeSchema(spec, dialect);
          const clientA = createClient({ schema: schemaA, driver: d1 });
          await push(clientA);

          const pull1 = await introspectSchema({ driver: d1 });
          const doc1DriftCount = pull1.warnings.filter(
            (w) => w.kind === "drift"
          ).length;

          // Pure canonical idempotence: serializeSchema(parseSchema(doc1)) === doc1
          const schemaB = parseSchema(pull1.document, { validate: true });
          const reserialized1 = serializeSchema(schemaB);
          const doc1CanonicalIdempotent =
            JSON.stringify(reserialized1) === JSON.stringify(pull1.document);

          // Push parsed Schema B onto completely fresh DB2
          const schemaBForPush = parseSchema(pull1.document, {
            validate: true,
          });
          const clientB = createClient({ schema: schemaBForPush, driver: d2 });
          await push(clientB);

          // Re-introspect DB2 and compare canonically against DB1
          const pull2 = await introspectSchema({ driver: d2 });
          const doc2DriftCount = pull2.warnings.filter(
            (w) => w.kind === "drift"
          ).length;
          const s1 = JSON.stringify(pull1.document);
          const s2 = JSON.stringify(pull2.document);
          const doc1EqualsDoc2 = s2 === s1;
          const docDiff = doc1EqualsDoc2 ? null : `doc1=${s1}\ndoc2=${s2}`;

          // Confirm dryRun push of Schema B against DB2 plans strictly 0 ops
          const verifyClient = createClient({
            schema: parseSchema(pull2.document, { validate: true }),
            driver: d2,
          });
          const dryRun = await createMigrationClient(verifyClient).push({
            dryRun: true,
          });

          return {
            doc1DriftCount,
            doc1CanonicalIdempotent,
            doc2DriftCount,
            doc1EqualsDoc2,
            docDiff,
            db2DryRunOutcome: dryRun.outcome,
            db2DryRunOpsCount: dryRun.operations.length,
          } satisfies RoundtripReport;
        });
        observe(dialect, report);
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
  check: (_spec, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `migrations pull roundtrip failed: ${String(err)}`,
        "pull JSON roundtrip has zero drift"
      );
    }
    for (const dialect of ["pglite", "sqlite3"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} pull JSON roundtrip has zero drift`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects non-empty dryRun drift after fresh-DB push",
      law: "pglite pull JSON roundtrip has zero drift",
      history: { fixed: "simple-pk-fk-cascade-all-default-scalars" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(o.value as RoundtripReport),
                  db2DryRunOpsCount: 1,
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 2. Views Canonical Roundtrip, `--light` Refusal & Invalid Document Refusals
// =============================================================================

type JsonSchemaEdgeCase =
  | "postgres-physical-defaults-and-skipped-column"
  | "views-enums-composite-fk-canonical-json-idempotence"
  | "light-introspection-strips-indexes-and-push-refuses-V11009"
  | "invalid-shape-throws-ValidationError-and-invalid-graph-throws-SchemaValidationError";

const JSON_SCHEMA_EDGE_CASES: readonly JsonSchemaEdgeCase[] = [
  "postgres-physical-defaults-and-skipped-column",
  "views-enums-composite-fk-canonical-json-idempotence",
  "light-introspection-strips-indexes-and-push-refuses-V11009",
  "invalid-shape-throws-ValidationError-and-invalid-graph-throws-SchemaValidationError",
];

function expectedJsonEdge(kind: JsonSchemaEdgeCase): unknown {
  switch (kind) {
    case "postgres-physical-defaults-and-skipped-column":
      return {
        rows: [
          { id: 1, qty: 7, ratio: 1.5 },
          { id: 2, qty: 7, ratio: 1.5 },
        ],
        generated: "increment",
        qty: 7,
        ratio: 1.5,
        columns: ["id", "qty", "ratio"],
        skipped: [["invoice", "duration"]],
        driftOps: 0,
      };
    case "views-enums-composite-fk-canonical-json-idempotence":
      return {
        docVersion: SCHEMA_DOCUMENT_VERSION,
        hasModels: true,
        hasViews: true,
        hasEnums: true,
        prefix: "tag",
        documentNull: { $jsonNull: "JsonNull" },
        preservesOmitAndMap: true,
        preservesViewMap: true,
        preservesJunctionAndVariants: true,
        attachedValidatorBuilt: true,
        attachedValidatorRefusesReserialize: "ValidationError",
        jsonTextRoundtripIdentical: true,
        objectRoundtripIdentical: true,
      };
    case "light-introspection-strips-indexes-and-push-refuses-V11009":
      return {
        pgliteLightFlag: true,
        pgliteFullHadIndexes: true,
        pgliteLightHasNoIndexes: true,
        pgliteLightCanonical: true,
        pglitePushRefusalCode: "V11009",
        sqliteLightFlag: true,
        sqliteFullHadIndexes: true,
        sqliteLightHasNoIndexes: true,
        sqliteLightCanonical: true,
        sqlitePushRefusalCode: "V11009",
      };
    case "invalid-shape-throws-ValidationError-and-invalid-graph-throws-SchemaValidationError":
      return {
        badVersionErr: "ValidationError",
        badFieldTypeErr: "ValidationError",
        unknownTopKeyErr: "ValidationError",
        unknownRelationTargetErr: "ValidationError",
        unknownFieldSchemaErr: "ValidationError",
        missingModelIdErr: "SchemaValidationError",
        fkReferencesNonUniqueErr: "SchemaValidationError",
        serializeUnvalidatedBrokenOk: true,
        serializeValidatedBrokenErr: "SchemaValidationError",
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

oracleProperty<JsonSchemaEdgeCase, unknown>({
  id: "viborm.migrations.pull-json-views-light-and-refusals",
  law: {
    statement:
      "Canonical JSON retains identifier prefixes and JSON null defaults. PostgreSQL generates incrementing keys and numeric defaults even on raw inserts, a partial index converges, and pull identifies the table and name of a skipped column while retaining its siblings. Light introspection omits indexes and push refuses it with V11009. Malformed shapes fail with ValidationError and invalid graphs with SchemaValidationError.",
    authority:
      "docs/content/docs/schema/json.mdx — The canonical form, Validating the graph, Errors. docs/content/docs/schema/introspect.mdx — PostgreSQL, What is skipped, A light document. docs/content/docs/schema/scalars/number.mdx — Auto-increment.",
    limits:
      "The physical default and partial index checks use a fresh PGlite namespace. The unrepresentable column is added after checking convergence. View round trips use the document API.",
  },
  owns: [
    "src/migrations/differ.ts",
    "src/migrations/drivers/sql.ts",
    "src/migrations/introspect/translate.ts",
    "src/schema/json/interpret.ts",
    "src/schema/json/serialize.ts",
  ],
  histories: {
    enumerated: JSON_SCHEMA_EDGE_CASES,
    states: [
      "physicalDefaultsAndSkippedColumn",
      "viewsAndEnumsCanonical",
      "lightPushRefusedV11009",
      "invalidShapeAndGraphRefused",
    ],
  },
  reached: (kind, trace) => {
    const val = trace.find((o) => o.checkpoint === "result")?.value as
      | Record<string, unknown>
      | undefined;
    if (!val) return [];
    if (
      kind === "postgres-physical-defaults-and-skipped-column" &&
      !differs(
        "result",
        "json schema edges match specification",
        val,
        expectedJsonEdge(kind)
      )
    ) {
      return ["physicalDefaultsAndSkippedColumn"];
    }
    if (
      kind === "views-enums-composite-fk-canonical-json-idempotence" &&
      val.hasViews === true &&
      val.jsonTextRoundtripIdentical === true
    ) {
      return ["viewsAndEnumsCanonical"];
    }
    if (
      kind === "light-introspection-strips-indexes-and-push-refuses-V11009" &&
      val.pglitePushRefusalCode === "V11009" &&
      val.sqlitePushRefusalCode === "V11009"
    ) {
      return ["lightPushRefusedV11009"];
    }
    if (
      kind ===
        "invalid-shape-throws-ValidationError-and-invalid-graph-throws-SchemaValidationError" &&
      val.badVersionErr === "ValidationError" &&
      val.missingModelIdErr === "SchemaValidationError"
    ) {
      return ["invalidShapeAndGraphRefused"];
    }
    return [];
  },
  label: (c) => c,
  model: expectedJsonEdge,
  driver: async (kind, observe) => {
    try {
      if (kind === "postgres-physical-defaults-and-skipped-column") {
        const result = await withIsolatedPair(
          "pglite",
          async (driver, _, ns) => {
            const invoice = s
              .model({
                id: s.int().id().increment(),
                qty: s.int().default(7),
                ratio: s.number().default(1.5),
              })
              .index(["qty"], {
                name: "qty_range",
                where: '"qty" BETWEEN 2 AND 9',
              });
            const client = createClient({ schema: { invoice }, driver });
            await push(client);
            const preview = await push(client, { dryRun: true });
            // Bypass application defaults. An ORM write could hide a missing DDL default.
            const table = `"${ns}"."invoice"`;
            await pgliteInstance.exec(
              `INSERT INTO ${table} DEFAULT VALUES;
             INSERT INTO ${table} DEFAULT VALUES;
             ALTER TABLE ${table} ADD COLUMN duration interval;`
            );
            const { rows } = await pgliteInstance.query(
              `SELECT id, qty, ratio FROM ${table} ORDER BY id`
            );
            const pull = await introspectSchema({ driver });
            const fields = pull.document.models.invoice?.fields;
            const id = fields?.id;
            const qty = fields?.qty;
            const ratio = fields?.ratio;
            return {
              rows,
              generated: id?.type === "int" && id.generate?.kind,
              qty: qty?.type === "int" && qty.default,
              ratio: ratio?.type === "number" && ratio.default,
              columns: Object.keys(fields ?? {}).sort(),
              skipped: pull.skipped
                .filter((item) => item.kind === "column")
                .map((item) => [item.table, item.name]),
              driftOps: preview.operations.length,
            };
          }
        );
        observe("result", result);
        return;
      }
      if (kind === "views-enums-composite-fk-canonical-json-idempotence") {
        const roleEnum = s
          .enum(["owner", "editor", "viewer"])
          .name("account_role");
        const tag = s.model({
          id: s.string().id().nanoid(12),
          publicCode: s.string().uuid({ prefix: "tag", generate: true }),
          metadata: s.json().default(null),
          label: s.string().unique(),
          articles: s.toMany(() => article),
        });
        const account = s
          .model({
            id: s.string().id().uuid(),
            email: s.string().unique(),
            secretHash: s.string().nullable(),
            role: roleEnum.default("viewer"),
            active: s.boolean().default(true),
            createdAt: s.dateTime().now(),
            updatedAt: s.dateTime().updatedAt(),
            articles: s.toMany(() => article).name("authored"),
            mentions: s.toMany(() => comment),
          })
          .map("accounts")
          .omit({ secretHash: true })
          .index(["role", "active"]);
        const article = s
          .model({
            id: s.string().id().uuid(),
            title: s.string(),
            published: s.boolean().default(false),
            views: s.int().default(0),
            authorId: s.string(),
            author: s
              .toOne(() => account)
              .name("authored")
              .fields("authorId")
              .references("id")
              .onDelete("cascade"),
            tags: s.toMany(() => tag).through("article_tags"),
            comments: s.toMany(() => comment),
          })
          .unique(["authorId", "title"]);
        const comment = s.model({
          id: s.string().id(),
          body: s.string(),
          subject: s
            .toOne({
              account: () => account,
              article: () => article,
            })
            .optional(),
        });
        const publishedArticle = s
          .view(() => article, {
            where: { published: true, views: { gte: 1 } },
            select: {
              id: true,
              title: true,
              authorId: true,
              author: { select: { email: true } },
            },
          })
          .map("published_articles_v");
        const richSchema = {
          account,
          article,
          tag,
          comment,
          publishedArticle,
        } as unknown as Schema;

        const doc1 = serializeSchema(richSchema);
        const fromObj = serializeSchema(parseSchema(doc1, { validate: true }));
        const fromJson = serializeSchema(
          parseSchema(JSON.stringify(doc1), { validate: true })
        );
        const withValidator = attachFieldSchemas(
          parseSchema(doc1, { validate: true }),
          { "account.email": v.string() }
        );
        let reserializeValidatorErr = "no-error";
        try {
          serializeSchema(withValidator);
        } catch (e) {
          reserializeValidatorErr =
            e instanceof ValidationError ? "ValidationError" : String(e);
        }
        const tagsField = doc1.models.article?.fields.tags;
        const code = fromJson.models.tag?.fields.publicCode;
        const metadata = fromObj.models.tag?.fields.metadata;
        const subjectField = doc1.models.comment?.fields.subject;
        observe("result", {
          docVersion: doc1.version,
          hasModels: Object.keys(doc1.models).length === 4,
          hasViews: Object.keys(doc1.views ?? {}).length === 1,
          hasEnums: Object.keys(doc1.enums ?? {}).length === 1,
          prefix: code?.type === "string" && code.generate?.prefix,
          documentNull: metadata?.type === "json" && metadata.default,
          preservesOmitAndMap:
            doc1.models.account?.table === "accounts" &&
            doc1.models.account?.omit?.includes("secretHash") === true,
          preservesViewMap:
            doc1.views?.publishedArticle?.table === "published_articles_v",
          preservesJunctionAndVariants:
            tagsField?.type === "toMany" &&
            "junction" in tagsField &&
            subjectField?.type === "toOne" &&
            "variants" in subjectField,
          attachedValidatorBuilt: withValidator.account !== undefined,
          attachedValidatorRefusesReserialize: reserializeValidatorErr,
          jsonTextRoundtripIdentical:
            JSON.stringify(fromJson) === JSON.stringify(doc1),
          objectRoundtripIdentical:
            JSON.stringify(fromObj) === JSON.stringify(doc1),
        });
        return;
      }

      if (
        kind === "light-introspection-strips-indexes-and-push-refuses-V11009"
      ) {
        const runLight = async (dialect: Dialect) =>
          withIsolatedPair(dialect, async (d1) => {
            const indexedModel = s
              .model({
                id: s.string().id(),
                code: s.string(),
                name: s.string(),
              })
              .index(["code", "name"]);
            const baseClient = createClient({
              schema: { item: indexedModel },
              driver: d1,
            });
            await push(baseClient);

            const full = await introspectSchema({ driver: d1 });
            const light = await introspectSchema({ driver: d1, light: true });
            const lightSchema = parseSchema(light.document, { validate: true });
            const lightClient = createClient({
              schema: lightSchema,
              driver: d1,
            });
            let refusalCode = "";
            try {
              await createMigrationClient(lightClient).push({ dryRun: true });
            } catch (e) {
              refusalCode =
                e && typeof e === "object" && "code" in e
                  ? String((e as { code: unknown }).code)
                  : "unknown";
            }
            const fullIndexes = Object.values(full.document.models).flatMap(
              (m) => m.indexes ?? []
            );
            const lightIndexes = Object.values(light.document.models).flatMap(
              (m) => m.indexes ?? []
            );
            return {
              lightFlag: light.document.light === true,
              fullHadIndexes: fullIndexes.length > 0,
              lightHasNoIndexes: lightIndexes.length === 0,
              lightCanonical:
                JSON.stringify(serializeSchema(parseSchema(light.document))) ===
                JSON.stringify(light.document),
              pushRefusalCode: refusalCode,
            };
          });

        const pg = await runLight("pglite");
        const sq = await runLight("sqlite3");
        observe("result", {
          pgliteLightFlag: pg.lightFlag,
          pgliteFullHadIndexes: pg.fullHadIndexes,
          pgliteLightHasNoIndexes: pg.lightHasNoIndexes,
          pgliteLightCanonical: pg.lightCanonical,
          pglitePushRefusalCode: pg.pushRefusalCode,
          sqliteLightFlag: sq.lightFlag,
          sqliteFullHadIndexes: sq.fullHadIndexes,
          sqliteLightHasNoIndexes: sq.lightHasNoIndexes,
          sqliteLightCanonical: sq.lightCanonical,
          sqlitePushRefusalCode: sq.pushRefusalCode,
        });
        return;
      }

      // invalid-shape-throws-ValidationError-and-invalid-graph-throws-SchemaValidationError
      const catchErrName = (fn: () => unknown): string => {
        try {
          fn();
          return "no-error";
        } catch (e) {
          if (e instanceof ValidationError) return "ValidationError";
          if (e instanceof SchemaValidationError)
            return "SchemaValidationError";
          return e instanceof Error ? e.name : String(e);
        }
      };

      const brokenNoIdModel = s.model({ title: s.string() });
      const brokenSchema = { noId: brokenNoIdModel } as unknown as Schema;
      const validSimpleSchema = {
        user: s.model({ id: s.string().id(), name: s.string() }),
      } as unknown as Schema;

      observe("result", {
        badVersionErr: catchErrName(() =>
          parseSchema({ version: 999, models: {} })
        ),
        badFieldTypeErr: catchErrName(() =>
          parseSchema({
            version: SCHEMA_DOCUMENT_VERSION,
            models: {
              a: { fields: { id: { type: "not-a-scalar", id: true } } },
            },
          })
        ),
        unknownTopKeyErr: catchErrName(() =>
          parseSchema({
            version: SCHEMA_DOCUMENT_VERSION,
            models: {},
            bogusKey: true,
          })
        ),
        unknownRelationTargetErr: catchErrName(() =>
          parseSchema(
            {
              version: SCHEMA_DOCUMENT_VERSION,
              models: {
                post: {
                  fields: {
                    id: { type: "string", id: true },
                    authorId: { type: "string" },
                    author: {
                      type: "toOne",
                      target: "missingModel",
                      fields: ["authorId"],
                      references: ["id"],
                    },
                  },
                },
              },
            },
            { validate: true }
          )
        ),
        unknownFieldSchemaErr: catchErrName(() =>
          attachFieldSchemas(validSimpleSchema, {
            "user.doesNotExist": v.string(),
          })
        ),
        missingModelIdErr: catchErrName(() =>
          parseSchema(
            {
              version: SCHEMA_DOCUMENT_VERSION,
              models: {
                noId: {
                  fields: {
                    title: { type: "string" },
                  },
                },
              },
            },
            { validate: true }
          )
        ),
        fkReferencesNonUniqueErr: catchErrName(() =>
          parseSchema(
            {
              version: SCHEMA_DOCUMENT_VERSION,
              models: {
                user: {
                  fields: {
                    id: { type: "string", id: true },
                    label: { type: "string" },
                    posts: { type: "toMany", target: "post" },
                  },
                },
                post: {
                  fields: {
                    id: { type: "string", id: true },
                    userLabel: { type: "string" },
                    author: {
                      type: "toOne",
                      target: "user",
                      fields: ["userLabel"],
                      references: ["label"],
                    },
                  },
                },
              },
            },
            { validate: true }
          )
        ),
        serializeUnvalidatedBrokenOk:
          serializeSchema(brokenSchema).models.noId !== undefined,
        serializeValidatedBrokenErr: catchErrName(() =>
          serializeSchema(brokenSchema, { validate: true })
        ),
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
        `json schema edge case failed: ${String(err)}`,
        "json schema edges match specification"
      );
    }
    const actual = observations.find((o) => o.checkpoint === "result")?.value;
    return (
      differs(
        "result",
        "json schema edges match specification",
        actual,
        expected
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects a skipped column attributed to another table",
      law: "json schema edges match specification",
      history: { enumerated: "postgres-physical-defaults-and-skipped-column" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" &&
          typeof o.value === "object" &&
          o.value !== null
            ? { ...o, value: { ...o.value, skipped: [["other", "duration"]] } }
            : o
        ),
    },
    {
      name: "rejects a lost generator prefix after JSON parsing",
      law: "json schema edges match specification",
      history: {
        enumerated: "views-enums-composite-fk-canonical-json-idempotence",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" &&
          typeof o.value === "object" &&
          o.value !== null
            ? { ...o, value: { ...o.value, prefix: undefined } }
            : o
        ),
    },
    {
      name: "rejects accepting a light document during migration push",
      law: "json schema edges match specification",
      history: {
        enumerated:
          "light-introspection-strips-indexes-and-push-refuses-V11009",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  pglitePushRefusalCode: "",
                },
              }
            : o
        ),
    },
  ],
});
