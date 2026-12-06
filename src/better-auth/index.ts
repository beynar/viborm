import type { Schema } from "@client/types";
import { DbNull, JsonNull } from "@schema/json-null";
import type { AnyModel } from "@schema/model";
import { getModelKeyCatalog } from "@schema/model/keys";
import type { AnyRelation } from "@schema/relation";
import type { Scalar } from "@schema/scalars/base";
import { idDomainOfState } from "@schema/scalars/string/id-domain";
import type { BetterAuthOptions } from "better-auth";
import {
  type AdapterFactoryConfig,
  type AdapterFactoryCustomizeAdapterCreator,
  type CleanedWhere,
  type CustomAdapter,
  createAdapterFactory,
  type DBAdapterDebugLogOption,
} from "better-auth/adapters";
import {
  type ResolvedNamedPolicy,
  resolveNamedOption,
  resolveNamedPolicy,
  type VibormAdapterOperation,
  type VibormNamedStatementsOption,
} from "./named";
import {
  isNullable,
  renderVibormSchema,
  type VibormSchemaOptions,
} from "./schema";
import { convertWhere, type VibormWhere, type WhereColumnFacts } from "./where";

export type {
  VibormAdapterOperation,
  VibormNamedStatementsOption,
} from "./named";
export {
  renderVibormSchema,
  type VibormSchemaInverse,
  type VibormSchemaOptions,
} from "./schema";

type Row = Record<string, unknown>;

type RelationInclude = true | { readonly take: number };
type Selection = { [key: string]: true | RelationInclude };
type Inclusion = { [key: string]: RelationInclude };

type AdapterArgs<
  Method extends
    | "create"
    | "findOne"
    | "findMany"
    | "update"
    | "consumeOne"
    | "incrementOne",
> = Parameters<NonNullable<CustomAdapter[Method]>>[0];

type JoinInput = NonNullable<AdapterArgs<"findOne">["join"]>;

/**
 * The subset of a VibORM client surface consumed by the adapter.
 * Satisfied by any `VibORMClient`, extended client, or `TransactionClient`.
 */
export interface VibormAdapterClient {
  readonly $schema: Schema;
  readonly $driver?: {
    readonly dialect?: string;
    readonly supportsTransactions?: boolean;
  };
  $transaction<R>(run: (tx: VibormAdapterClient) => Promise<R>): Promise<R>;
}

export interface VibormAdapterConfig {
  /** Better Auth adapter debug logging configuration. */
  readonly debugLogs?: DBAdapterDebugLogOption;
  /** Use plural model names (all Better Auth model keys end in `s`). Defaults to `false`. */
  readonly usePlural?: boolean;
  /**
   * Enable or disable interactive `$transaction` wrapping for Better Auth.
   * Defaults to `client.$driver?.supportsTransactions ?? true`.
   */
  readonly transaction?: boolean;
  /**
   * Opt into VibORM's `named: true` server-side prepared statements for
   * recurrent bounded Better Auth hot paths.
   */
  readonly namedStatements?: VibormNamedStatementsOption;
  /** Default options forwarded to `createSchema` (`@better-auth/cli`). */
  readonly schema?: VibormSchemaOptions;
}

interface ModelDelegate {
  create(args: { data: Row; named?: boolean }): Promise<Row>;
  findUnique(args: {
    where: VibormWhere;
    select?: Selection;
    include?: Inclusion;
    named?: boolean;
  }): Promise<Row | null>;
  findFirst(args: {
    where: VibormWhere;
    select?: Selection;
    include?: Inclusion;
    named?: boolean;
  }): Promise<Row | null>;
  findMany(args: {
    where: VibormWhere;
    take: number;
    skip?: number;
    orderBy?: Record<string, "asc" | "desc">;
    select?: Selection;
    include?: Inclusion;
    named?: boolean;
  }): Promise<Row[]>;
  count(args: { where: VibormWhere; named?: boolean }): Promise<number>;
  updateMany(args: {
    where: VibormWhere;
    data: Row;
    limit?: number;
    named?: boolean;
  }): Promise<{ count: number }>;
  updateMany(args: {
    where: VibormWhere;
    data: Row;
    select: Selection;
    limit?: number;
    named?: boolean;
  }): Promise<Row[]>;
  deleteMany(args: {
    where: VibormWhere;
    limit?: number;
    named?: boolean;
  }): Promise<{ count: number }>;
  deleteMany(args: {
    where: VibormWhere;
    select: Selection;
    limit?: number;
    named?: boolean;
  }): Promise<Row[]>;
}

const DEFAULT_SCHEMA_PATH = "./auth-schema.ts";
const identityRow = (found: Row): Row => found;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A one-key `{ set }` object is VibORM's write envelope for JSON columns; wrap
 * a literal Better Auth JSON object of that shape so it is stored verbatim.
 */
const isJsonSetEnvelope = (value: unknown): boolean =>
  isPlainRecord(value) &&
  Object.hasOwn(value, "set") &&
  Object.keys(value).length === 1;

function wrapJsonWriteData(
  data: Row,
  jsonColumns: ReadonlySet<string>,
  nonNullableJsonColumns: ReadonlySet<string>
): Row {
  if (jsonColumns.size === 0) return data;
  let wrapped: Row | undefined;
  for (const key of Object.keys(data)) {
    if (!jsonColumns.has(key)) continue;
    const value = data[key];
    if (
      nonNullableJsonColumns.has(key) &&
      (value === null || value === DbNull)
    ) {
      wrapped ??= { ...data };
      wrapped[key] = JsonNull;
    } else if (isJsonSetEnvelope(value)) {
      wrapped ??= { ...data };
      wrapped[key] = { set: value };
    }
  }
  return wrapped ?? data;
}

/** Compact identifier formats that VibORM stores without text-folding filters. */
const COMPACT_ID_FORMATS = new Set(["uuid", "uuidv7", "ulid", "ksuid"]);

function isTextFoldableScalar(scalar: Scalar): boolean {
  const state = scalar["~"].state;
  if (state.type !== "string" || state.array) return false;
  const domain = idDomainOfState(state);
  return domain === undefined || !COMPACT_ID_FORMATS.has(domain.format);
}

function collectModelKeySets(model: AnyModel): {
  readonly uniqueColumns: ReadonlySet<string>;
  readonly addressableUnique: ReadonlySet<string>;
  readonly textFoldable: ReadonlySet<string>;
  readonly jsonColumns: ReadonlySet<string>;
  readonly nonNullableJsonColumns: ReadonlySet<string>;
} {
  const catalog = getModelKeyCatalog(model);
  const uniqueColumns = new Set<string>();
  const addressableUnique = new Set<string>();
  const textFoldable = new Set<string>();
  const jsonColumns = new Set<string>();
  const nonNullableJsonColumns = new Set<string>();
  // Unconditional single-column unique keys: addressable keys plus total unique
  // indexes only (partial unique indexes are excluded by the key catalog).
  for (const fields of catalog.referenceableKeys) {
    if (fields.length === 1) {
      uniqueColumns.add(fields[0]!);
    }
  }
  // Bare single-scalar selectors safe for `findUnique({ where: { [field]: v } })`.
  // In the key catalog, `name === undefined` holds exclusively for bare scalar keys.
  for (const key of catalog.addressableKeys) {
    if (key.name === undefined) {
      addressableUnique.add(key.fields[0]!);
    }
  }
  for (const [field, scalar] of Object.entries(
    model["~"].state.scalars as Record<string, Scalar>
  )) {
    if (isTextFoldableScalar(scalar)) {
      textFoldable.add(field);
    }
    const state = scalar["~"].state;
    if (state.type === "json" && !state.array) {
      jsonColumns.add(field);
      if (!state.nullable) {
        nonNullableJsonColumns.add(field);
      }
    }
  }
  return {
    uniqueColumns,
    addressableUnique,
    textFoldable,
    jsonColumns,
    nonNullableJsonColumns,
  };
}

function singleTargetModel(relation: AnyRelation): AnyModel | undefined {
  return relation["~"].state.target.kind === "model"
    ? (relation["~"].settleTarget() as AnyModel)
    : undefined;
}

interface ResolvedJoin {
  readonly key: string;
  readonly many: boolean;
}

/**
 * Resolve the exact relation key declared on `baseModel` in `client.$schema`
 * matching a Better Auth join `{ from, to }` to `joinedModel`.
 *
 * Inspects the actual VibORM models so generated schemas, `usePlural`, custom
 * names, multi-FK pairs, and hand-authored schemas all work without guessing.
 * Returns `undefined` when no exact relation exists (Better Auth then runs its
 * fallback join query cleanly).
 */
function resolveSchemaJoin(
  schema: Schema,
  baseModelName: string,
  joinedModelName: string,
  on: { readonly from: string; readonly to: string }
): ResolvedJoin | undefined {
  const baseModel = schema[baseModelName]!;
  const joinedModel = schema[joinedModelName];
  if (!joinedModel) return undefined;

  const baseRelations = baseModel["~"].state.relations as Record<
    string,
    AnyRelation
  >;
  const joinedRelations = joinedModel["~"].state.relations as Record<
    string,
    AnyRelation
  >;

  // Case 1: base model owns the foreign key (`from` -> `joined.to`).
  for (const [key, relation] of Object.entries(baseRelations)) {
    const state = relation["~"].state;
    const fk = state.foreignKey;
    if (
      fk &&
      fk.fields.length === 1 &&
      fk.references.length === 1 &&
      fk.fields[0] === on.from &&
      fk.references[0] === on.to &&
      singleTargetModel(relation) === joinedModel
    ) {
      return { key, many: false };
    }
  }

  // Case 2: joined model owns the foreign key (`to` -> `base.from`).
  // Every owning FK in a constructed VibORM schema has exactly one paired
  // inverse on its target model (enforced by R002/R009 at client creation).
  for (const relation of Object.values(joinedRelations)) {
    const state = relation["~"].state;
    const fk = state.foreignKey;
    if (
      fk &&
      fk.fields.length === 1 &&
      fk.references.length === 1 &&
      fk.fields[0] === on.to &&
      fk.references[0] === on.from &&
      singleTargetModel(relation) === baseModel
    ) {
      const [key, inverse] = Object.entries(baseRelations).find(([, inv]) => {
        const invState = inv["~"].state;
        return (
          !invState.foreignKey &&
          singleTargetModel(inv) === joinedModel &&
          invState.name === state.name
        );
      })!;
      return { key, many: inverse["~"].state.cardinality === "many" };
    }
  }

  return undefined;
}

interface ModelMeta {
  readonly model: string;
  readonly modelKey: string;
  readonly delegate: ModelDelegate;
  readonly whereFacts: WhereColumnFacts;
  readonly uniqueColumns: ReadonlySet<string>;
  readonly addressableUnique: ReadonlySet<string>;
  readonly jsonColumns: ReadonlySet<string>;
  readonly nonNullableJsonColumns: ReadonlySet<string>;
  readonly fullRow: Selection;
  readonly joins: Map<string, ResolvedJoin | null>;
}

interface ReadPlan {
  readonly select?: Selection;
  readonly include?: Inclusion;
  readonly rename: (found: Row) => Row;
}

const PLAIN_READ: ReadPlan = { rename: identityRow };

const isUniqueScalarEquality = (
  clause: CleanedWhere,
  columns: ReadonlySet<string>
): boolean =>
  clause.operator === "eq" &&
  clause.mode !== "insensitive" &&
  clause.value !== null &&
  clause.value !== undefined &&
  (clause.value as unknown) !== DbNull &&
  columns.has(clause.field);

const createOperations =
  (
    client: VibormAdapterClient,
    config: {
      readonly usePlural: boolean;
      readonly namedPolicy: ResolvedNamedPolicy;
      readonly schemaOptions: VibormSchemaOptions | undefined;
    }
  ): AdapterFactoryCustomizeAdapterCreator =>
  ({ options, schema, getDefaultModelName, getFieldName, getModelName }) => {
    const columns = (modelKey: string, fields: string[]): Selection =>
      Object.fromEntries(
        fields.map((field) => [getFieldName({ model: modelKey, field }), true])
      );

    // Precompute per-model metadata once per adapter instance so hot calls
    // avoid rebuilding column maps, closures, and key sets.
    const metaCache = new Map<string, ModelMeta>();
    const metaOf = (model: string): ModelMeta => {
      let cached = metaCache.get(model);
      if (cached) return cached;
      if (!Object.hasOwn(client.$schema, model)) {
        throw new Error(
          `vibormAdapter: the VibORM client has no model '${model}'. Regenerate its schema with createSchema.`
        );
      }
      const modelKey = getDefaultModelName(model);
      const baFields = schema[modelKey]!.fields;
      const nullableSet = new Set(
        Object.entries(baFields)
          .filter(
            ([field, attribute]) => field !== "id" && isNullable(attribute)
          )
          .map(([field, attribute]) => attribute.fieldName ?? field)
      );
      const {
        uniqueColumns,
        addressableUnique,
        textFoldable,
        jsonColumns,
        nonNullableJsonColumns,
      } = collectModelKeySets(client.$schema[model]!);
      cached = {
        model,
        modelKey,
        delegate: (client as unknown as Record<string, ModelDelegate>)[model]!,
        whereFacts: {
          nullable: (column) => nullableSet.has(column),
          supportsInsensitive: (column) => textFoldable.has(column),
        },
        uniqueColumns,
        addressableUnique,
        jsonColumns,
        nonNullableJsonColumns,
        fullRow: columns(modelKey, ["id", ...Object.keys(baFields)]),
        joins: new Map(),
      };
      metaCache.set(model, cached);
      return cached;
    };

    const resolvedJoin = (
      meta: ModelMeta,
      joinedModel: string,
      on: { readonly from: string; readonly to: string }
    ): ResolvedJoin | undefined => {
      const cacheKey = `${joinedModel}\0${on.from}\0${on.to}`;
      let cached = meta.joins.get(cacheKey);
      if (cached === undefined) {
        cached =
          resolveSchemaJoin(client.$schema, meta.model, joinedModel, on) ??
          null;
        meta.joins.set(cacheKey, cached);
      }
      return cached ?? undefined;
    };

    /**
     * Whether `conditions` pin at most one row via a case-sensitive AND-only
     * equality on a single-column unique key.
     */
    const isUniqueWhere = (
      meta: ModelMeta,
      conditions: readonly CleanedWhere[]
    ): boolean => {
      if (conditions.length === 0) return false;
      if (conditions.some((clause) => clause.connector === "OR")) return false;
      return conditions.some((clause) =>
        isUniqueScalarEquality(clause, meta.uniqueColumns)
      );
    };

    /**
     * Build `include` (when no explicit `select` is given, hitting VibORM's
     * cached default projections) or `select` (when explicit fields are given).
     */
    const buildReadPlan = (
      meta: ModelMeta,
      select: string[] | undefined,
      join: JoinInput | undefined
    ): ReadPlan => {
      const own =
        select && select.length > 0
          ? columns(meta.modelKey, select)
          : undefined;
      if (!join) {
        return own ? { select: own, rename: identityRow } : PLAIN_READ;
      }
      const relations: Inclusion = {};
      const renames: [expectedKey: string, relationKey: string][] = [];
      let matched = 0;
      for (const [name, { on, relation, limit }] of Object.entries(join)) {
        const targetKey = getDefaultModelName(name);
        const targetModel = getModelName(targetKey);
        const match = resolvedJoin(meta, targetModel, on);
        if (!match) continue;
        matched += 1;
        relations[match.key] =
          match.many && relation !== "one-to-one" && limit !== undefined
            ? { take: limit }
            : true;
        if (name !== match.key) {
          renames.push([name, match.key]);
        }
      }
      if (matched === 0) {
        return own ? { select: own, rename: identityRow } : PLAIN_READ;
      }
      const rename =
        renames.length === 0
          ? identityRow
          : (found: Row) => {
              for (const [expectedKey, relKey] of renames) {
                found[expectedKey] = found[relKey];
                delete found[relKey];
              }
              return found;
            };
      if (own) {
        return { select: { ...own, ...relations }, rename };
      }
      return { include: relations, rename };
    };

    const namedArg = (
      operation: VibormAdapterOperation,
      meta: ModelMeta,
      shape: {
        readonly where?: readonly CleanedWhere[];
        readonly hasCustomSelect?: boolean;
        readonly hasJoin?: boolean;
        readonly hasOffset?: boolean;
        readonly updateFieldCount?: number;
      } = {}
    ): { named: boolean } | Record<never, never> => {
      const decision = resolveNamedOption(config.namedPolicy, {
        operation,
        model: meta.model,
        modelKey: meta.modelKey,
        ...shape,
      });
      return decision === undefined ? {} : { named: decision };
    };

    return {
      create: async <T>({ model, data }: AdapterArgs<"create">) => {
        const meta = metaOf(model);
        return (await meta.delegate.create({
          data: wrapJsonWriteData(
            data,
            meta.jsonColumns,
            meta.nonNullableJsonColumns
          ),
          ...namedArg("create", meta),
        })) as T;
      },

      findOne: async <T>({
        model,
        where: conditions,
        select,
        join,
      }: AdapterArgs<"findOne">) => {
        const meta = metaOf(model);
        const read = buildReadPlan(meta, select, join);
        const named = namedArg("findOne", meta, {
          where: conditions,
          hasCustomSelect: Boolean(select && select.length > 0),
          hasJoin: Boolean(join && Object.keys(join).length > 0),
        });
        const uniqueClause =
          conditions.length === 1 &&
          isUniqueScalarEquality(conditions[0]!, meta.addressableUnique)
            ? conditions[0]!
            : undefined;
        const found = uniqueClause
          ? await meta.delegate.findUnique({
              where: { [uniqueClause.field]: uniqueClause.value },
              ...(read.select ? { select: read.select } : {}),
              ...(read.include ? { include: read.include } : {}),
              ...named,
            })
          : await meta.delegate.findFirst({
              where: convertWhere(conditions, meta.whereFacts),
              ...(read.select ? { select: read.select } : {}),
              ...(read.include ? { include: read.include } : {}),
              ...named,
            });
        return (found ? read.rename(found) : null) as T | null;
      },

      findMany: async <T>({
        model,
        where: conditions,
        limit,
        offset,
        sortBy,
        select,
        join,
      }: AdapterArgs<"findMany">) => {
        // VibORM reads a negative `take` from the end, as Prisma does.
        if (limit < 0) {
          throw new Error(
            `vibormAdapter: a limit of ${limit} rows is negative. Better Auth counts rows from the first, and SQL refuses it.`
          );
        }
        const meta = metaOf(model);
        const read = buildReadPlan(meta, select, join);
        const found = await meta.delegate.findMany({
          where: convertWhere(conditions, meta.whereFacts),
          take: limit,
          ...(offset ? { skip: offset } : {}),
          ...(sortBy
            ? {
                orderBy: {
                  [getFieldName({ model: meta.modelKey, field: sortBy.field })]:
                    sortBy.direction,
                },
              }
            : {}),
          ...(read.select ? { select: read.select } : {}),
          ...(read.include ? { include: read.include } : {}),
          ...namedArg("findMany", meta, {
            where: conditions,
            hasCustomSelect: Boolean(select && select.length > 0),
            hasJoin: Boolean(join && Object.keys(join).length > 0),
            hasOffset: Boolean(offset),
          }),
        });
        return read.rename === identityRow
          ? (found as T[])
          : (found.map(read.rename) as T[]);
      },

      count: ({ model, where: conditions }) => {
        const meta = metaOf(model);
        return meta.delegate.count({
          where: convertWhere(conditions, meta.whereFacts),
          ...namedArg("count", meta, { where: conditions }),
        });
      },

      update: async <T>({
        model,
        where: conditions,
        update,
      }: AdapterArgs<"update">) => {
        const meta = metaOf(model);
        const data = wrapJsonWriteData(
          update as Row,
          meta.jsonColumns,
          meta.nonNullableJsonColumns
        );
        const [updated] = await meta.delegate.updateMany({
          where: convertWhere(conditions, meta.whereFacts),
          data,
          select: meta.fullRow,
          ...(isUniqueWhere(meta, conditions) ? {} : { limit: 1 }),
          ...namedArg("update", meta, {
            where: conditions,
            updateFieldCount: Object.keys(data).length,
          }),
        });
        return (updated ?? null) as T | null;
      },

      updateMany: async ({ model, where: conditions, update }) => {
        const meta = metaOf(model);
        const data = wrapJsonWriteData(
          update,
          meta.jsonColumns,
          meta.nonNullableJsonColumns
        );
        return (
          await meta.delegate.updateMany({
            where: convertWhere(conditions, meta.whereFacts),
            data,
            ...namedArg("updateMany", meta, {
              where: conditions,
              updateFieldCount: Object.keys(data).length,
            }),
          })
        ).count;
      },

      delete: async ({ model, where: conditions }) => {
        const meta = metaOf(model);
        await meta.delegate.deleteMany({
          where: convertWhere(conditions, meta.whereFacts),
          ...namedArg("delete", meta, { where: conditions }),
        });
      },

      deleteMany: async ({ model, where: conditions }) => {
        const meta = metaOf(model);
        return (
          await meta.delegate.deleteMany({
            where: convertWhere(conditions, meta.whereFacts),
            ...namedArg("deleteMany", meta, { where: conditions }),
          })
        ).count;
      },

      consumeOne: async <T>({
        model,
        where: conditions,
      }: AdapterArgs<"consumeOne">) => {
        const meta = metaOf(model);
        const [consumed] = await meta.delegate.deleteMany({
          where: convertWhere(conditions, meta.whereFacts),
          select: meta.fullRow,
          ...(isUniqueWhere(meta, conditions) ? {} : { limit: 1 }),
          ...namedArg("consumeOne", meta, { where: conditions }),
        });
        return (consumed ?? null) as T | null;
      },

      incrementOne: async <T>({
        model,
        where: conditions,
        increment,
        set,
      }: AdapterArgs<"incrementOne">) => {
        const meta = metaOf(model);
        const deltas = Object.entries(increment).map(([field, delta]) => [
          field,
          { increment: delta },
        ]);
        const data: Row = {
          ...(set
            ? wrapJsonWriteData(
                set,
                meta.jsonColumns,
                meta.nonNullableJsonColumns
              )
            : undefined),
          ...Object.fromEntries(deltas),
        };
        const [updated] = await meta.delegate.updateMany({
          where: convertWhere(conditions, meta.whereFacts),
          data,
          select: meta.fullRow,
          ...(isUniqueWhere(meta, conditions) ? {} : { limit: 1 }),
          ...namedArg("incrementOne", meta, {
            where: conditions,
            updateFieldCount: Object.keys(data).length,
          }),
        });
        return (updated ?? null) as T | null;
      },

      createSchema: async ({ file, tables }) => {
        const numericIds =
          config.schemaOptions?.numericIds ??
          options.advanced?.database?.generateId === "serial";
        const usePlural = config.schemaOptions?.usePlural ?? config.usePlural;
        return {
          code: renderVibormSchema(tables, {
            ...config.schemaOptions,
            usePlural,
            numericIds,
          }),
          path: file ?? config.schemaOptions?.path ?? DEFAULT_SCHEMA_PATH,
          overwrite: true,
        };
      },
    };
  };

const BASE_FACTORY_CONFIG = {
  adapterId: "viborm",
  adapterName: "VibORM Adapter",
  // VibORM owns each dialect's spelling of JSON, arrays, dates, booleans,
  // and auto-increment integer primary keys.
  supportsJSON: true,
  supportsArrays: true,
  supportsDates: true,
  supportsBooleans: true,
  supportsNumericIds: true,
  supportsUUIDs: false,
  customTransformInput: ({ data, fieldAttributes }) => {
    if (fieldAttributes.type !== "json") return data;
    if (data === null) {
      return isNullable(fieldAttributes) ? DbNull : JsonNull;
    }
    return data;
  },
} satisfies AdapterFactoryConfig;

/**
 * Official Better Auth database adapter backed by a VibORM client.
 *
 * @example
 * ```ts
 * import { betterAuth } from "better-auth";
 * import { vibormAdapter } from "viborm/better-auth";
 *
 * export const auth = betterAuth({
 *   database: vibormAdapter(db, { namedStatements: true }),
 * });
 * ```
 */
export function vibormAdapter(
  client: VibormAdapterClient,
  config: VibormAdapterConfig = {}
) {
  const {
    debugLogs = false,
    usePlural = false,
    transaction,
    namedStatements,
    schema: schemaOptions,
  } = config;
  const namedPolicy = resolveNamedPolicy(namedStatements);
  const useTransactions =
    transaction ?? client.$driver?.supportsTransactions ?? true;

  return (options: BetterAuthOptions) => {
    const createFor = (
      targetClient: VibormAdapterClient,
      tx: AdapterFactoryConfig["transaction"]
    ) =>
      createAdapterFactory({
        config: {
          ...BASE_FACTORY_CONFIG,
          debugLogs,
          usePlural,
          transaction: tx,
        },
        adapter: createOperations(targetClient, {
          usePlural,
          namedPolicy,
          schemaOptions,
        }),
      })(options);

    return createFor(
      client,
      useTransactions
        ? (run) => client.$transaction((tx) => run(createFor(tx, false)))
        : false
    );
  };
}
