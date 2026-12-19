// viborm/ordering: the order of a list's members, as fractional keys.
//
// One string field per ordered model holds a key (`keys.ts`): reads are
// sorted by the list's fields then the key (the `order` capability), a row
// created without a key is appended to its list (`append.ts`, computed by the
// INSERT itself), and `move` writes one row. `rekey` respaces a list: how an
// existing table adopts the extension, and how a list whose keys have grown
// too long, or tie, is repaired (`move` does it on its own when it must).

import type { StandardSchemaV1 } from "@standard-schema/spec";
import type {
  NoExtraOperationKeys,
  OperationPayload,
  OperationResult,
} from "../client/exports";
import {
  ClientInitializationError,
  NotFoundError,
  QueryError,
} from "../errors";
import { ValidationError } from "../errors/validation";
import type { StampedFields } from "../extensions/contract";
import { defaults } from "../extensions/defaults";
import { extension } from "../extensions/extension";
import { modelMethods } from "../extensions/methods-part";
import { computed, joined, stored } from "../extensions/values";
import type {
  AnyTarget,
  ClientSchema,
  DelegateConfig,
  DelegateOperationArgs,
  DelegateOperationResult,
  EmptyFacts,
  Extension,
  Facts,
  ModelSql,
  NoArguments,
  Target,
  VibORMClient,
  VibORMConfig,
} from "../index";
import { getRowKey } from "../schema/model/keys";
import { type Sql, sql } from "../sql/sql";
import { appendKey } from "./append";
import { between, equal, jitter, spellings } from "./between";
import { isKeyFormat, keyBetween } from "./keys";
import { placed } from "./placed";

export { isKey, isKeyFormat, keyBetween, MAX_KEY_LENGTH } from "./keys";

/**
 * A Standard Schema validator for a key field: `rank:
 * s.string().schema(orderingKey)` refuses, on every write that sets the
 * field (nested ones too), a value that is not an ordering key. A create
 * that leaves the field out is appended, not validated.
 */
export const orderingKey = Object.freeze({
  "~standard": Object.freeze({
    version: 1 as const,
    vendor: "viborm",
    // An integer part of 10^8 or more is refused: appends go past the last
    // key, and 9×10^8 of them stay possible after any written one.
    validate: (value: unknown) =>
      isKeyFormat(value) && value[0] !== "9"
        ? { value }
        : {
            issues: [
              {
                message:
                  "must be an ordering key (digits, viborm/ordering) with an integer part below 10^8: leave it out to append, or use move",
              },
            ],
          },
  }),
  // Its `validate` answers the string it was given, or issues.
}) as StandardSchemaV1<string>;

/** One ordered model: its key field, and the fields that name its list. */
export interface OrderingModel {
  /** A required string field: the member's key. A literal default only
   * serves rows written without the extension. */
  readonly key: string;
  /** Scalar fields whose values name a list; none: one list. */
  readonly within?: readonly string[];
}
export type OrderingConfig = Readonly<Record<string, OrderingModel>>;

type Schema = VibORMConfig["schema"];
type AnyModel = Schema[string];
type Names<Config extends OrderingConfig> = keyof Config & string;
type Row = Readonly<Record<string, unknown>>;
/** One update of a move: the row's selector, and what it writes. */
type Write = readonly [Row, Row];
type Delegate = Readonly<
  Record<string, (args: object) => PromiseLike<unknown>>
>;
const NAME = "viborm.ordering";
/** Passes of a move's read-and-write path, respacing between them. */
const MOVE_ATTEMPTS = 3;
/** A move the one-statement path did not write. */
const MISSED = Symbol("missed");

/** A model's ordering facts, checked against the schema once. */
/** An object's fields that hold a value: a field given `undefined` is left
 * out, as in any update. */
const defined = (object: object): Row =>
  Object.fromEntries(
    Object.entries(object).filter(([, value]) => value !== undefined)
  );

/** A plain object: what `data` is, as an update's data. */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

interface Ordered {
  readonly name: string;
  readonly key: string;
  readonly within: readonly string[];
  /** The row key's fields: how one row is addressed. */
  readonly identity: readonly string[];
  readonly model: AnyModel;
  /** Its `updatedAt()` fields, kept as stored (`storedOf`). */
  readonly stored: Row;
}

/**
 * The model's `updatedAt()` fields, each kept as stored (`stored()`):
 * ordering's own writes (move, respace, rekey) place a row, they do not
 * change it. A field a move's `data` names is written as named.
 */
const storedOf = (model: AnyModel): Row => {
  const scalars = model["~"].state.scalars;
  return Object.fromEntries(
    Object.keys(scalars)
      .filter((field) => {
        const { autoGenerate, array } = scalars[field]!["~"].state;
        return autoGenerate?.kind === "updatedAt" && !array;
      })
      .map((field) => [field, stored()])
  );
};

function refuse(message: string): never {
  throw new ClientInitializationError(`ordering: ${message}`, {
    meta: { extension: NAME },
  });
}

function admit(schema: Schema, config: OrderingConfig): readonly Ordered[] {
  return Object.entries(config).map(([name, entry]) => {
    if (!Object.hasOwn(schema, name)) refuse(`unknown model "${name}".`);
    // A refusal about one of the model's fields.
    const field = (text: string) => refuse(`${name}.${text}`);
    // Checked to be a model of the schema above.
    const model = schema[name]!;
    const scalars = model["~"].state.scalars;
    const identity: readonly string[] | undefined = getRowKey(model)?.fields;
    if (identity === undefined)
      refuse(`${name} needs a primary or unique key.`);
    const key = entry.key;
    const state = Object.hasOwn(scalars, key)
      ? scalars[key]!["~"].state
      : field(`${key} is not a scalar field.`);
    if (state.type !== "string" || state.array || state.nullable)
      field(`${key} must be a required string field.`);
    // A literal default is how an existing table adopts the extension (its
    // rows take it, then `rekey`); a create of the client appends instead.
    if (
      state.autoGenerate !== undefined ||
      (state.hasDefault && typeof state.default !== "string")
    )
      field(
        `${key} can only default to a literal string: ordering appends the key.`
      );
    if (identity.includes(key))
      field(`${key} cannot be part of the model's key.`);
    const within = [...(entry.within ?? [])];
    for (const named of within) {
      if (!Object.hasOwn(scalars, named))
        field(`within names "${named}", not a scalar field.`);
      if (scalars[named]!["~"].state.array)
        field(`within names "${named}", a list field.`);
    }
    if (new Set(within).size !== within.length)
      field("within names a field twice.");
    if (within.includes(key))
      field(`within cannot name the key field "${key}".`);
    return Object.freeze({
      name,
      key,
      within,
      identity,
      model,
      stored: storedOf(model),
    });
  });
}

// ---------------------------------------------------------------------------
// move and rekey
// ---------------------------------------------------------------------------

const PLACEMENTS = ["after", "before", "first", "last", "key"] as const;

// Two values of one list field: a Date by its instant, else by text (a
// bigint read back as a number names the same list).
const same = (left: unknown, right: unknown) =>
  left === right ||
  (left instanceof Date && right instanceof Date
    ? left.getTime() === right.getTime()
    : left !== null &&
      right !== null &&
      left !== undefined &&
      right !== undefined &&
      String(left) === String(right));

const fieldsOf = (fields: readonly string[], row: Row): Row =>
  Object.fromEntries(fields.map((field) => [field, row[field] ?? null]));

/** A delegate's write, as respacing calls it. */
interface Writes {
  readonly updateMany: (
    args: object
  ) => PromiseLike<{ readonly count: number }>;
}

type Order = readonly Readonly<Record<string, "asc" | "desc">>[];
/** An order's terms, field by field. */
type Terms = readonly (readonly [string, "asc" | "desc"])[];

/** `fields`' columns, under `alias` where given, named `prefix` and their rank. */
const aliased = (
  q: ModelSql,
  fields: readonly string[],
  prefix: string,
  alias?: string
) =>
  fields.map(
    (field, n) => sql`${q.column(field, alias)} AS ${sql.raw(`${prefix}${n}`)}`
  );

/**
 * Respacing's keys, read from a derived table the `updateMany` joins (one
 * statement, the table read once before any row changes, on every
 * dialect). Over the lists holding a member the call sees that `where`
 * matches (every list, without it), each member is ranked in the list's
 * current order; the members the call may update by writing the key are
 * movable, the others fixed. A movable member takes a short key between the
 * keys of the fixed ones around the place it takes (its own place, or with
 * `order` the place of the movable member of that rank), `10`, `11`, … where
 * the list has none; a fixed member whose key is not a key bounds nothing.
 * A row is written only while it holds the list and the key it was ranked
 * with, so a member another writer moved meanwhile keeps that writer's
 * place.
 */
/**
 * A column of respacing's joined table: named `0viborm_…`, which no schema
 * identifier can be (they start with a letter or `_`).
 */
const named = (q: ModelSql, name: string): Sql =>
  q.name("r", `0viborm_${name}`);

const respacing = (ordered: Ordered, where: unknown, order: Order): string => {
  const terms: Terms = order.flatMap((term) => Object.entries(term));
  return joined<string>({
    value: (q) => named(q, "nk"),
    rows: (q, read) => respaceRows(ordered, where, terms, q, read),
    join: (q, target) => respaceJoin(ordered, where, terms, q, target),
  });
};

/**
 * Respacing's keys as a list, for a database whose UPDATE joins no derived
 * table (SurrealDB): every member of each list respaced is read, in the
 * call's unit, each list is placed as the joined statement places it
 * (`placed.ts`), and a member is named by its identity, its list and the key
 * it was ranked with, so one another writer moved meanwhile keeps that
 * writer's place.
 */
async function respaceRows(
  ordered: Ordered,
  where: unknown,
  terms: Terms,
  q: ModelSql,
  read: (statement: Sql) => Promise<readonly Row[]>
): Promise<{ where: Row; value: unknown }[]> {
  const { key, within, identity } = ordered;
  const table = q.table();
  // The lists respaced: those holding a member the call sees `where` matches.
  const seen = sql`WHERE ${q.visible("", { where: where as object | undefined })}`;
  let lists: readonly Row[];
  if (within.length > 0)
    lists = await read(
      sql`SELECT ${sql.join(aliased(q, within, "w"), ", ")} FROM ${table} ${seen} GROUP BY ${sql.join(
        within.map((_, at) => sql.raw(`w${at}`)),
        ", "
      )}`
    );
  else
    lists =
      where === undefined ||
      (await read(sql`SELECT VALUE { id: id } FROM ${table} ${seen} LIMIT 1`))
        .length > 0
        ? [{}]
        : [];
  const movable = sql`(IF ${q.visible("", { update: [key] })} { true } ELSE { false })`;
  const entries: { where: Row; value: unknown }[] = [];
  for (const list of lists) {
    const held = Object.fromEntries(
      within.map((field, at) => [field, list[`w${at}`] ?? null])
    );
    const conditions = equal(q, held, "= NONE");
    const rows = await read(
      sql`SELECT ${sql.join(
        [
          sql`${q.column(key)} AS k`,
          ...aliased(q, identity, "i"),
          ...aliased(
            q,
            terms.map(([field]) => field),
            "o"
          ),
          sql`${movable} AS v`,
        ],
        ", "
      )} FROM ${table}${
        conditions.length > 0
          ? sql` WHERE ${sql.join(conditions, " AND ")}`
          : sql.empty
      }`
    );
    const next = placed(
      rows.map((row) => ({
        key: row.k ?? null,
        identity: identity.map((_, at) => row[`i${at}`]),
        order: terms.map((_, at) => row[`o${at}`] ?? null),
        movable: row.v === true,
      })),
      terms.map(([, way]) => way)
    );
    for (const [index, row] of rows.entries()) {
      const value = next[index];
      if (value === null || value === undefined) continue;
      entries.push({
        where: {
          ...Object.fromEntries(
            identity.map((field, at) => [field, row[`i${at}`]])
          ),
          ...held,
          [key]: row.k ?? null,
        },
        value,
      });
    }
  }
  return entries;
}

function respaceJoin(
  ordered: Ordered,
  where: unknown,
  terms: Terms,
  q: ModelSql,
  target: string
): { source: Sql; on: Sql } {
  const { key, within, identity } = ordered;
  const s = spellings[q.dialect as "postgresql" | "sqlite" | "mysql"];
  const column = (field: string, alias?: string) => q.column(field, alias);
  const at = (alias: string, prefix: string, count: number) =>
    Array.from({ length: count }, (_, n) => sql.raw(`${alias}.${prefix}${n}`));
  const ids = (alias: string) => at(alias, "i", identity.length);
  const lists = (alias: string) => at(alias, "w", within.length);
  const byList = (alias: string, ...more: Sql[]) =>
    within.length + more.length === 0
      ? sql.empty
      : sql`PARTITION BY ${sql.join([...lists(alias), ...more], ", ")} `;
  const current = (alias: string) =>
    sql.join([sql.raw(`${alias}.k`), ...ids(alias)], ", ");
  // The lists respaced: those holding a member the call sees `where` matches.
  const seen = q.visible("w", { where: where as object | undefined });
  const listed =
    within.length === 0 && where === undefined
      ? sql`1 = 1`
      : sql`EXISTS (SELECT 1 FROM ${q.table("w")} WHERE ${sql.join(
          [
            ...within.map((field) =>
              s.same(column(field, "w"), column(field, "s"))
            ),
            seen,
          ],
          " AND "
        )})`;
  const members = sql`SELECT ${sql.join(
    [
      ...aliased(q, identity, "i", "s"),
      ...aliased(q, within, "w", "s"),
      sql`${column(key, "s")} AS k`,
      ...aliased(
        q,
        terms.map(([field]) => field),
        "o",
        "s"
      ),
      sql`(CASE WHEN ${q.visible("s", { update: [key] })} THEN 1 ELSE 0 END) AS v`,
    ],
    ", "
  )} FROM ${q.table("s")} WHERE ${listed}`;
  const bound = sql`(p.v = 0 AND ${s.digits(sql.raw("p.k"))})`;
  const picked = [
    ...terms.map(
      ([, direction], n) =>
        sql`${sql.raw(`p.o${n}`)} ${sql.raw(direction === "desc" ? "DESC" : "ASC")}`
    ),
    current("p"),
  ];
  const v = sql.raw("p.v");
  // The members after each, as a growing frame: MySQL rescans a frame that
  // ends at UNBOUNDED FOLLOWING for each row.
  const backwards = sql.join(
    [sql.raw("p.k DESC"), ...ids("p").map((id) => sql`${id} DESC`)],
    ", "
  );
  const running = (by: Sql) =>
    sql`OVER (${byList("p")}ORDER BY ${by} ROWS UNBOUNDED PRECEDING)`;
  const ranked = sql`SELECT p.*, SUM(CASE WHEN ${bound} THEN 1 ELSE 0 END) ${running(current("p"))} AS seg, MAX(CASE WHEN ${bound} THEN p.k END) ${running(current("p"))} AS lo, MIN(CASE WHEN ${bound} THEN p.k END) ${running(backwards)} AS hi, ROW_NUMBER() OVER (${byList("p", v)}ORDER BY ${current("p")}) AS slot, ROW_NUMBER() OVER (${byList("p", v)}ORDER BY ${sql.join(picked, ", ")}) AS pick FROM (${members}) AS p`;
  const segment = sql.join([...lists("q"), sql.raw("q.seg")], ", ");
  const movables = sql`SELECT q.*, ROW_NUMBER() OVER (PARTITION BY ${segment} ORDER BY ${current("q")}) AS r, COUNT(*) OVER (PARTITION BY ${segment}) AS cnt FROM (${ranked}) AS q WHERE q.v = 1`;
  // A place's key: its rank among the movable members between two fixed
  // keys, fixed width, the last digit not zero.
  const keyOf = (alias: string) => {
    const g = (name: string) => sql.raw(`${alias}.${name}`);
    const n = sql`(${g("slot")} - 1)`;
    return sql`CASE WHEN ${g("lo")} IS NULL AND ${g("hi")} IS NULL THEN ${s.concat(
      s.text(sql`length(${s.text(n)})`),
      s.text(n)
    )} ELSE ${between(
      s,
      g("lo"),
      g("hi"),
      s.concat(
        s.pad(s.text(g("r")), sql`length(${s.text(g("cnt"))})`),
        sql`'1'`
      )
    )} END`;
  };
  const keyed =
    terms.length === 0
      ? sql`SELECT ${sql.join([...ids("g"), ...lists("g")], ", ")}, g.k, ${keyOf("g")} AS nk FROM (${movables}) AS g`
      : sql`WITH g AS (${movables}) SELECT ${sql.join([...ids("m"), ...lists("m")], ", ")}, m.k, ${keyOf("t")} AS nk FROM g AS t JOIN g AS m ON ${sql.join(
          [
            ...within.map((_, n) =>
              s.same(sql.raw(`t.w${n}`), sql.raw(`m.w${n}`))
            ),
            sql`t.slot = m.pick`,
          ],
          " AND "
        )}`;
  // Its columns, named as no column of the model can be (`joined`): the
  // UPDATE's own columns stay unambiguous beside them.
  const names = [
    ...identity.map((_, n) => `i${n}`),
    ...within.map((_, n) => `w${n}`),
    "k",
    "nk",
  ];
  const source = sql`SELECT ${sql.join(
    names.map(
      (name) => sql`${sql.raw(`x.${name}`)} AS ${q.name(`0viborm_${name}`)}`
    ),
    ", "
  )} FROM (${keyed}) AS x`;
  const r = (name: string) => named(q, name);
  return {
    source: sql`(${source}) AS r`,
    on: sql.join(
      [
        ...identity.map(
          (field, n) => sql`${r(`i${n}`)} = ${column(field, target)}`
        ),
        // Still in the list and at the key it was ranked with.
        ...within.map((field, n) => s.same(r(`w${n}`), column(field, target))),
        sql`${column(key, target)} = ${r("k")}`,
        sql`${r("nk")} IS NOT NULL`,
      ],
      " AND "
    ),
  };
}

/**
 * Respace through the client: one `updateMany` of the lists' members the
 * call may update, its keys read from a joined table, so every extension applies
 * (rows, permissions, hooks, the cache); `updatedAt` stays as stored.
 * Returns the rows rewritten.
 */
async function respace(
  ordered: Ordered,
  writes: Writes,
  passed: Row,
  where: unknown,
  order: Order = []
): Promise<number> {
  const written = await writes.updateMany({
    ...passed,
    data: {
      ...ordered.stored,
      [ordered.key]: respacing(ordered, where, order),
    },
  });
  return written.count;
}

/** A lazy result: nothing runs until it is awaited, so an array
 * transaction refuses it before any statement is sent. */
const lazily = <T>(run: () => Promise<T>) => {
  let started: Promise<T> | undefined;
  const result = () => (started ??= run());
  return {
    then: <A = T, B = never>(
      onFulfilled?: ((value: T) => A | PromiseLike<A>) | null,
      onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null
    ) => result().then(onFulfilled, onRejected),
    catch: <B = never>(
      onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null
    ) => result().catch(onRejected),
    finally: (onFinally?: (() => void) | null) => result().finally(onFinally),
  };
};

function methods(ordered: Ordered) {
  const { name, key, within, identity, model, stored } = ordered;
  const scalars = model["~"].state.scalars;
  /** A row read with its key: the unique selector naming it, a cursor. */
  const rowKey = getRowKey(model)!;
  const selectorOf = (row: Row): Row =>
    rowKey.name === undefined
      ? { [rowKey.fields[0]!]: row[rowKey.fields[0]!] }
      : { [rowKey.name]: fieldsOf(rowKey.fields, row) };
  // A nullable list field: the engine's cursor over the default order cannot
  // seek past it, so the anchor's neighbours are read within its list.
  const open = within.some((field) => scalars[field]!["~"].state.nullable);
  const keyOrder = [key, ...identity].map((field) => ({
    [field]: "asc" as const,
  }));
  const selection = Object.fromEntries(
    [...identity, ...within, key].map((field) => [field, true])
  );
  // What a move's `data` writes: the model's own fields, never the key nor
  // the list's, and no relation (a nested write may change the list, or a
  // related key a foreign key cascades into it).
  const placing = [key, ...within];
  const invalid = (message: string): never => {
    throw new ValidationError("update", [
      { message: `${name}.move: ${message}`, path: "" },
    ]);
  };
  /** The fields `where` names with a value (a compound selector's too): how
   * the moved row is recognised among rows read, without reading it. */
  const named = (where: Row): Row => {
    const fields: Record<string, unknown> = {};
    const take = (from: object, top: boolean) => {
      for (const [field, value] of Object.entries(from))
        if (Object.hasOwn(scalars, field)) {
          if (
            value === null ||
            value instanceof Date ||
            typeof value !== "object"
          )
            fields[field] = value;
        }
        // A compound selector's fields; never a logical operator's.
        else if (
          top &&
          value !== null &&
          typeof value === "object" &&
          !["AND", "OR", "NOT"].includes(field)
        )
          take(value, false);
    };
    take(where, true);
    return fields;
  };
  async function place(
    delegate: Delegate,
    args: Readonly<Record<string, unknown>>
  ) {
    // `move`'s overload typed `where`, the row's unique filter, which the
    // reads below validate.
    const {
      where,
      after,
      before,
      first,
      last,
      key: given,
      to,
      data,
      select,
      include,
      omit,
      ...passed
    } = args as Record<string, unknown> & { where: Row };
    const chosen = PLACEMENTS.filter((option) => args[option] !== undefined);
    if (chosen.length > 1 || (chosen.length === 0 && to === undefined))
      invalid("give exactly one of after, before, first, last, key, or to.");
    if (to !== undefined && (after !== undefined || before !== undefined))
      invalid("to goes with first, last or key, not with after or before.");
    if (given !== undefined && !isKeyFormat(given))
      invalid("key takes an ordering key (isKeyFormat, keyBetween).");
    if (
      (first !== undefined && first !== true) ||
      (last !== undefined && last !== true)
    )
      invalid("first and last take true.");
    // `to` names the list's fields: the update that moves the row validates it.
    const list = to as Row | undefined;
    if (list !== undefined) {
      const fields = Object.keys(list);
      if (
        fields.length !== within.length ||
        !within.every((field) => fields.includes(field))
      )
        invalid(`to names the list's fields: ${within.join(", ")}.`);
    }
    // Read once: the copy is what is checked and written.
    const extra = isRecord(data) ? defined(data) : {};
    if (
      data !== undefined &&
      (!isRecord(data) ||
        Object.keys(extra).some(
          (field) => !Object.hasOwn(scalars, field) || placing.includes(field)
        ))
    )
      invalid(
        `data writes the model's own fields beside the key: not ${placing.join(", ")}${within.length === 0 ? "" : " (to moves the row between lists)"}, nor a relation.`
      );
    // The anchor's unique filter, validated by the read of the anchor.
    const anchor = (after ?? before) as Row | undefined;
    // The side the row's neighbour is read on: below it (before an anchor,
    // last of a list), else above. Without an anchor only `first` decides:
    // an `after` that names none (`null`) is no anchor.
    const back = anchor === undefined ? first !== true : after === undefined;
    const projection = defined({ select, include, omit });
    // Every write of the move writes what `data` names beside its key and
    // list, its `updatedAt()` fields as stored.
    const update = (selected: Row, written: Row) =>
      delegate.update!({
        ...passed,
        where: selected,
        data: { ...stored, ...extra, ...written },
        ...projection,
      });
    // The first of `writes` that finds its row; none: `missed`, else the
    // move's row is missing.
    const settle = async (writes: readonly Write[], missed?: typeof MISSED) => {
      for (const [selected, written] of writes)
        try {
          return await update(selected, written);
        } catch (error) {
          if (!(error instanceof NotFoundError)) throw error;
        }
      if (missed) return missed;
      throw new NotFoundError(name, "move");
    };
    // A key the caller computed (`keyBetween` over the neighbours it
    // shows): written as given, in one update, nothing read first.
    if (given !== undefined)
      return settle([[where, { [key]: given, ...list }]]);
    const recognised = named(where);
    const fields = Object.keys(recognised);
    const isMoved = (row: Row) =>
      fields.length > 0 &&
      fields.every((field) => same(row[field], recognised[field]));
    const reading = {
      ...selection,
      ...Object.fromEntries(fields.map((field) => [field, true])),
    };
    // The caller's reads of the model, with the call's own arguments.
    const one = async (args: object) =>
      // A read of the model answers one of its rows, or none.
      (await delegate.findUnique!({ ...passed, ...args })) as Row | null;
    // Rows read around the row's place, from it outward.
    const many = async (args: object) => {
      // A read of the model answers its rows.
      const rows = (await delegate.findMany!({ ...passed, ...args })) as Row[];
      return back ? [...rows].reverse() : rows;
    };
    // Already in place: its key stays; what `data` writes is written.
    const inPlace = async () => {
      if (Object.keys(extra).length > 0) return settle([[where, {}]]);
      const row = await one({ where, ...projection });
      if (row === null) throw new NotFoundError(name, "move");
      return row;
    };
    /**
     * The move as one UPDATE (two where the row changes list), its key
     * computed by the statement from the keys around its place
     * (`between.ts`), the row written only while it is where the key was
     * computed for: PostgreSQL and SQLite. MISSED where no write matched (a
     * missing or tied neighbour, a gap used up, a missing row): the move then
     * reads and respaces.
     */
    const inStatement = async (): Promise<unknown> => {
      // MySQL locks every row a statement's subqueries read (the locating
      // SELECT … FOR UPDATE and the UPDATE alike): concurrent moves into one
      // list deadlocked 37 times in 240 there (measured), none on the read
      // path, which reads the neighbours by a consistent read.
      const q = (delegate as unknown as { $sql: ModelSql }).$sql;
      const { dialect } = q;
      if (dialect !== "postgresql" && dialect !== "sqlite") return MISSED;
      const anchored = anchor && named(anchor);
      if (
        fields.length === 0 ||
        (anchored !== undefined && Object.keys(anchored).length === 0)
      )
        return MISSED;
      const s = spellings[dialect];
      const table = q.table();
      const column = (field: string, alias?: string) => q.column(field, alias);
      const matches = (alias: string, fields: Row) =>
        sql.join(equal(q, fields, "IS NULL", alias), " AND ");
      // Not that row: where a field it names is NULL in another row, the
      // match is unknown there, and that row is still another one.
      const other = (alias: string, fields: Row) =>
        sql`NOT COALESCE((${matches(alias, fields)}), 1 = 0)`;
      // The anchor and the neighbours are read as the caller sees them: each
      // read takes the call's row domain (`RowsOf`), as every read of the
      // engine does, so a hidden anchor is a missing one and a hidden member
      // is no neighbour. The moved row is the UPDATE's own target, which the
      // UPDATE reads under that domain already.
      // The list's fields: `to`'s, else read, the anchor's or the row's own.
      // A NULL in `to` is never read here: `inList` tests it with IS NULL.
      const listed = (field: string) => {
        if (list !== undefined) return q.value(field, list[field]);
        const alias = anchored ? "a" : "m";
        return sql`(SELECT ${column(field, alias)} FROM ${table} AS ${sql.raw(alias)} WHERE ${matches(alias, anchored ?? recognised)}${
          anchored ? sql` AND ${q.visible("a")}` : sql.empty
        })`;
      };
      // A required list field compares with `=`; a nullable one NULL-safely.
      const inList = (alias?: string) =>
        within.length === 0
          ? sql`1 = 1`
          : sql.join(
              within.map((field) =>
                // `to` names the list by value: no NULL to compare safely.
                list?.[field] === null
                  ? sql`${column(field, alias)} IS NULL`
                  : scalars[field]!["~"].state.nullable && list === undefined
                    ? s.same(column(field, alias), listed(field))
                    : sql`${column(field, alias)} = ${listed(field)}`
              ),
              " AND "
            );
      const anchorKey =
        anchored &&
        sql`SELECT ${column(key, "a")} FROM ${table} AS a WHERE ${matches("a", anchored)} AND ${other("a", recognised)} AND ${s.digits(column(key, "a"))} AND ${q.visible("a")}`;
      // The nearest key on one side, in the list, the moved row aside.
      const nearest = (aggregate: "MIN" | "MAX") =>
        sql`SELECT ${sql.raw(aggregate)}(${column(key, "n")}) FROM ${table} AS n WHERE ${inList("n")} AND ${other("n", recognised)} AND ${s.digits(column(key, "n"))} AND ${q.visible("n")}${
          anchored && anchorKey
            ? sql` AND ${column(key, "n")} ${sql.raw(aggregate === "MIN" ? ">=" : "<=")} (${anchorKey}) AND ${other("n", anchored)}`
            : sql.empty
        }`;
      // The keys around the row's place.
      const edge = anchorKey ?? sql`NULL`;
      const [lower, upper] = back
        ? [nearest("MAX"), edge]
        : [edge, nearest("MIN")];
      const placed = between(
        s,
        lower,
        upper,
        jitter(),
        anchorKey && (back ? "upper" : "lower")
      );
      // A row of the list already there: written by no statement here, so
      // the read path answers it unchanged.
      const away = sql`NOT ((${lower}) IS NULL OR ${column(key)} > (${lower})) OR NOT ((${upper}) IS NULL OR ${column(key)} < (${upper}))`;
      const keyed = { [key]: computed(() => [placed]) };
      // Written only while the row is where its key was computed for.
      const guarded = (condition: Sql, written: Row): Write => {
        const guard = sql`CASE WHEN ${placed} IS NOT NULL AND (${condition}) THEN ${column(key)} END`;
        return [{ ...where, [key]: { equals: () => guard } }, written];
      };
      // Its own list, or a model of one list: the key alone.
      if (within.length === 0 || (anchored === undefined && list === undefined))
        return settle([guarded(away, keyed)], MISSED);
      const joined = {
        ...keyed,
        ...Object.fromEntries(
          within.map((field) => [
            field,
            anchored === undefined
              ? list![field]
              : computed(() => [listed(field)]),
          ])
        ),
      };
      // The key alone while the row stays in the list (no permission on the
      // list fields needed), else the key and the list; `to` tries the move
      // first. A list field in the row key is written by the read path, by
      // value.
      const outside = guarded(sql`NOT COALESCE((${inList()}), 1 = 0)`, joined);
      const inside = guarded(sql`${inList()} AND (${away})`, keyed);
      return settle(
        list !== undefined
          ? [outside, inside]
          : within.some((field) => identity.includes(field))
            ? [inside]
            : [inside, outside],
        MISSED
      );
    };
    const moved = await inStatement();
    if (moved !== MISSED) return moved;
    for (let attempt = 1; ; attempt++) {
      if (attempt > MOVE_ATTEMPTS)
        throw new QueryError(
          `${name}.move: the list kept changing under concurrent writes; try again.`
        );
      let group = list ?? {};
      // Whether the row is known to be in `group` already.
      let home = within.length === 0;
      let edge: string | null = null;
      let rows: Row[];
      if (anchor !== undefined) {
        // The anchor and the rows after (or before) it in the list's order
        // (the `order` capability), the moved row recognised among them.
        // The moved row itself is not read.
        // The anchor itself, by all it states, where the cursor cannot
        // carry it: a nullable list field, or a condition beside its key.
        const at =
          open || Object.keys(anchor).length > 1
            ? await one({ where: anchor, select: reading })
            : undefined;
        rows =
          at === null
            ? []
            : await many({
                ...(at && { where: fieldsOf(within, at), orderBy: keyOrder }),
                cursor: at ? selectorOf(at) : anchor,
                take: back ? -3 : 3,
                select: reading,
              });
        const [found] = rows;
        if (found === undefined) throw new NotFoundError(name, "move anchor");
        // The anchor left the list it was read in before its neighbours
        // were: the cursor's row is outside them, and the row read in its
        // place is another one. Read again.
        if (
          at &&
          !rowKey.fields.every((field) => same(found[field], at[field]))
        )
          continue;
        if (isMoved(found)) invalid("a row cannot be placed next to itself.");
        group = fieldsOf(within, found);
        // The key field is a string: `ordering` admitted it as one.
        edge = found[key] as string;
        rows = rows
          .slice(1)
          .filter((row) =>
            within.every((field) => same(row[field], found[field]))
          );
      } else {
        if (list === undefined && within.length > 0) {
          // First or last of its own list: the one read of the row.
          const moved = await one({ where, select: selection });
          if (moved === null) throw new NotFoundError(name, "move");
          group = fieldsOf(within, moved);
          home = true;
        }
        // The list's two rows at that end, the moved row recognised.
        rows = await many({
          where: group,
          take: back ? -2 : 2,
          select: reading,
        });
      }
      // Already the neighbour on that side: nothing to write.
      if (rows[0] !== undefined && isMoved(rows[0])) return inPlace();
      const neighbour =
        // The key field is a string: `ordering` admitted it as one.
        (rows.find((row) => !isMoved(row))?.[key] as string | undefined) ??
        null;
      const [low, high] = back ? [neighbour, edge] : [edge, neighbour];
      let next: string | undefined;
      try {
        if (
          (low === null || isKeyFormat(low)) &&
          (high === null || isKeyFormat(high))
        )
          next = keyBetween(low, high);
      } catch {
        // Tied neighbours, or an integer past 10^9: the list is respaced
        // below.
      }
      if (next === undefined || !isKeyFormat(next)) {
        // Tied or malformed neighbours, or a gap split too often: the
        // list is respaced, then read again.
        await respace(
          ordered,
          // A delegate has `updateMany`; its index signature names no member.
          delegate as unknown as Writes,
          passed,
          within.length === 0 ? undefined : group
        );
        continue;
      }
      // The row's list is not read: its key alone is written where the row
      // is in `group` already (so a reorder needs no permission on the list
      // fields), else the key and the list. `to` tries the move first.
      const keyed = { [key]: next };
      const stay: Write = [{ ...where, ...group }, keyed];
      const outsideGroup = (): Row => ({
        OR: Object.entries(group).flatMap<Row>(([field, value]) =>
          value === null
            ? [{ [field]: { not: null } }]
            : scalars[field]!["~"].state.nullable
              ? [{ [field]: { not: value } }, { [field]: null }]
              : [{ [field]: { not: value } }]
        ),
      });
      const join = (guarded: boolean): Write => [
        guarded
          ? {
              ...where,
              AND:
                where.AND === undefined
                  ? [outsideGroup()]
                  : [where.AND, outsideGroup()].flat(),
            }
          : where,
        { ...keyed, ...group },
      ];
      return settle(
        home
          ? [[where, keyed]]
          : list === undefined
            ? [stay, join(false)]
            : [join(true), stay]
      );
    }
  }

  // The host binds each model's methods once per view, to its delegate.
  return (delegate: Delegate) => ({
    move: (args: Readonly<Record<string, unknown>>) =>
      lazily(() => place(delegate, args)),
    rekey: (args: Readonly<Record<string, unknown>> = {}) =>
      lazily(async () => {
        const { where, orderBy, ...passed } = args;
        // `rekey`'s overload typed `orderBy`; each term is checked below.
        const order = (
          orderBy === undefined
            ? []
            : Array.isArray(orderBy)
              ? orderBy
              : [orderBy]
        ) as Readonly<Record<string, "asc" | "desc">>[];
        for (const term of order)
          for (const [field, direction] of Object.entries(term))
            if (
              !Object.hasOwn(scalars, field) ||
              (direction !== "asc" && direction !== "desc")
            )
              throw new ValidationError("update", [
                {
                  path: "orderBy",
                  message: `${name}.rekey: orderBy takes { field: "asc" | "desc" } over the model's scalar fields.`,
                },
              ]);
        // The lists the matched rows are in, each respaced: named by the
        // UPDATE itself, through the caller's view (`Respace`).
        return {
          count: await respace(
            ordered,
            // A delegate has `updateMany`; its index signature names no member.
            delegate as unknown as Writes,
            passed,
            where,
            order
          ),
        };
      }),
  });
}

// ---------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------

type ModelArgs<
  C extends VibORMConfig,
  K,
  O extends "update" | "findMany",
> = OperationPayload<O, ClientSchema<C>[K & keyof ClientSchema<C>]>;
type Unique<C extends VibORMConfig, K> = ModelArgs<C, K, "update">["where"];
type Projection<C extends VibORMConfig, K> = Omit<
  ModelArgs<C, K, "update">,
  "where" | "data"
>;
/** A row of model `K` of client `M`, as an `update` returns it. */
// The schema's own: a list's fields and the order's are inputs, whatever a
// `defaultOmit` presents.
type RowOf<C extends VibORMConfig, K> = OperationResult<
  "update",
  ClientSchema<C>[K & keyof ClientSchema<C>],
  object
>;
type WithinOf<
  Config extends OrderingConfig,
  K extends keyof Config,
> = Config[K]["within"] extends readonly (infer F extends string)[] ? F : never;
/** A list, by the values of its fields. */
type ListOf<
  C extends VibORMConfig,
  Config extends OrderingConfig,
  K extends keyof Config,
> = {
  readonly [F in WithinOf<Config, K>]: RowOf<C, K>[F & keyof RowOf<C, K>];
};
type None<Keys extends string> = { readonly [P in Keys]?: never };
/** Where `move` puts the row: exactly one of these. (The client type, the
 * first parameter, is no longer read: kept so 1.7.0 spellings compile.) */
export type MovePlacement<
  _M,
  C extends VibORMConfig,
  Config extends OrderingConfig,
  K extends keyof Config,
> =
  | ({ readonly after: Unique<C, K> } & None<
      "before" | "first" | "last" | "key" | "to"
    >)
  | ({ readonly before: Unique<C, K> } & None<
      "after" | "first" | "last" | "key" | "to"
    >)
  | ({ readonly first: true; readonly to?: ListOf<C, Config, K> } & None<
      "after" | "before" | "last" | "key"
    >)
  | ({ readonly last: true; readonly to?: ListOf<C, Config, K> } & None<
      "after" | "before" | "first" | "key"
    >)
  | ({ readonly key: string; readonly to?: ListOf<C, Config, K> } & None<
      "after" | "before" | "first" | "last"
    >)
  | ({ readonly to: ListOf<C, Config, K> } & None<
      "after" | "before" | "first" | "last" | "key"
    >);
/** The model's own scalar fields, as declared (an omitted one included). */
type ScalarsOf<C extends VibORMConfig, K> = ClientSchema<C>[K &
  keyof ClientSchema<C>] extends {
  readonly "~": { readonly state: { readonly scalars: infer S } };
}
  ? keyof S
  : never;
type UpdateData<C extends VibORMConfig, K> = NonNullable<
  NonNullable<ModelArgs<C, K, "update">>["data"]
>;
/** What a move writes beside the key, in the same UPDATE: an update's data
 * of the model's own fields, but the key and the list's (`to` moves a row
 * between lists), and no relation. */
type MoveData<
  C extends VibORMConfig,
  Config extends OrderingConfig,
  K extends keyof Config,
> = {
  readonly [F in Exclude<
    ScalarsOf<C, K> & keyof UpdateData<C, K>,
    Config[K]["key"] | WithinOf<Config, K>
  >]?: UpdateData<C, K>[F];
} & None<Config[K]["key"] | WithinOf<Config, K>>;
type MoveArgs<
  M,
  C extends VibORMConfig,
  Config extends OrderingConfig,
  K extends keyof Config,
> = Projection<C, K> & {
  readonly where: Unique<C, K>;
  readonly data?: MoveData<C, Config, K>;
} & MovePlacement<M, C, Config, K>;
/** The key `Spelled` names that `Allowed` has not. */
type Sealed<Spelled, Allowed> = Record<
  Exclude<keyof NonNullable<Spelled>, keyof Allowed>,
  never
>;
/**
 * What a move reads of the model it is called on, from the delegate's own
 * client (`Self`) where it carries one: an `ordering(...)` held before
 * `$extends` is built against no client, and its own target knows no model.
 * One conditional over the config, each member read from its answer: the
 * config is known before the model is.
 */
type Moved<
  Self,
  M,
  C extends VibORMConfig,
  Config extends OrderingConfig,
  K extends keyof Config,
> = DelegateConfig<Self, C> extends infer Own extends VibORMConfig
  ? {
      readonly args: MoveArgs<M, Own, Config, K>;
      readonly update: NonNullable<ModelArgs<Own, K, "update">>;
      readonly model: ClientSchema<Own>[K & keyof ClientSchema<Own>];
      readonly data: MoveData<Own, Config, K>;
      readonly list: ListOf<Own, Config, K>;
      readonly rekey: RekeyArgs<Own, K>;
    }
  : never;
/** `Moved`, as `SealedMove` reads it. */
interface MovedModel {
  readonly update: unknown;
  readonly model: AnyModel;
  readonly data: unknown;
  readonly list: unknown;
}
/**
 * A move's own keys, refused where they name nothing: `where` and the
 * anchors as an update's `where` is, `data` and `to` against the fields they
 * may write. `A` is inferred from the call, so every key it spells is known
 * to `MoveArgs`; demanding `never` for the others refuses them however the
 * argument was written. Three mapped types, not one with a conditional per
 * key: comparing two ordered clients' `move` (two `ordering()` calls) then
 * cost 2.5M instantiations instead of 0.1M.
 */
type SealedMove<A, Of extends MovedModel> = {
  readonly [P in keyof A &
    ("where" | "after" | "before")]?: NoExtraOperationKeys<
    "update",
    { readonly where: A[P] },
    Of["update"],
    Of["model"]
  >["where"];
} & {
  readonly [P in keyof A & "data"]?: Sealed<A[P], Of["data"]>;
} & { readonly [P in keyof A & "to"]?: Sealed<A[P], Of["list"]> };
type FindArg<C extends VibORMConfig, K, P extends string> = NonNullable<
  ModelArgs<C, K, "findMany">
>[P & keyof NonNullable<ModelArgs<C, K, "findMany">>];
type RekeyOrder<C extends VibORMConfig, K> = {
  readonly [F in keyof RowOf<C, K>]?: "asc" | "desc";
};
type RekeyArgs<C extends VibORMConfig, K> = {
  readonly where?: FindArg<C, K, "where">;
  readonly orderBy?: RekeyOrder<C, K> | readonly RekeyOrder<C, K>[];
};

/** One ordered model's methods. Exported so an exported client's
 * declaration names it instead of spelling its arguments out. */
export type OrderingMethods<
  M,
  C extends VibORMConfig,
  Config extends OrderingConfig,
  K extends keyof Config,
> = {
  // The arguments and the row are typed from the delegate `move` is called
  // on (`Self`): the row follows every extension applied after this one.
  move<
    Self,
    const A extends DelegateOperationArgs<
      Self,
      Moved<Self, M, C, Config, K>["args"]
    >,
  >(
    this: Self,
    args: A & SealedMove<A, Moved<Self, M, C, Config, K>>
  ): PromiseLike<DelegateOperationResult<Self, "update", A>>;
  // Generic as `move` is, so a call's arguments (`deleted`, …) pass along.
  rekey<Self, A extends Moved<Self, M, C, Config, K>["rekey"]>(
    this: Self,
    args?: A
  ): PromiseLike<{ count: number }>;
};
/** The scalar fields of one model, by name. */
type ScalarFieldsOf<T extends AnyTarget, M> = M extends keyof ClientSchema<
  T["config"]
>
  ? Extract<keyof ClientSchema<T["config"]>[M]["~"]["state"]["scalars"], string>
  : never;

/** Each entry's model and fields, as the client `$extends` is called on has them. */
type OrderingModelsOf<T extends AnyTarget> = {
  readonly [M in keyof ClientSchema<T["config"]> & string]?: {
    readonly key: FieldName<T, M>;
    readonly within?: readonly FieldName<T, M>[];
  };
};

/**
 * A field's name: the model's scalars complete, and a name widened to
 * `string` (built at runtime) is accepted, the runtime's to check. A literal
 * typo is refused by `KnownModels`.
 */
type FieldName<T extends AnyTarget, M> =
  | ScalarFieldsOf<T, M>
  | (string & Record<never, never>);

/** A literal name the model lacks reads `never`; one widened to `string` passes. */
type Known<Name, Fields> = string extends Name
  ? Name
  : Name extends Fields
    ? Name
    : never;

/**
 * A model or a field the config names that the client lacks: refused where
 * it is written.
 */
type KnownModels<Config, T extends AnyTarget> = {
  readonly [M in keyof Config]: M extends keyof ClientSchema<T["config"]>
    ? Config[M] extends {
        readonly key: infer Key;
        readonly within?: readonly (infer Within)[];
      }
      ? {
          readonly key: Known<Key, ScalarFieldsOf<T, M>>;
          readonly within?: readonly Known<Within, ScalarFieldsOf<T, M>>[];
        }
      : Config[M]
    : never;
};

/**
 * What `ordering(config)` adds: each ordered model's methods, its appended
 * key. A view it lists is read in its order, and gains no method: each one
 * writes.
 */
type OrderingFacts<T extends AnyTarget, Config extends OrderingConfig> = Facts<
  Record<never, never>,
  {
    readonly [K in Names<Config> &
      keyof ClientSchema<T["config"]> as ClientSchema<
      T["config"]
    >[K]["~"]["state"] extends
      | { readonly view: object }
      | { readonly readOnly: true }
      ? never
      : K]: OrderingMethods<
      VibORMClient<T["config"], T["state"]>,
      T["config"],
      Config,
      K
    >;
  },
  NoArguments,
  never,
  {
    [K in Names<Config>]: StampedFields<K, Config[K]["key"]>;
  }[Names<Config>]
>;

/** No client: what an extension written apart from one is built against. */
type Untyped = Target<
  VibORMConfig<Record<never, never>>,
  AnyTarget["state"],
  EmptyFacts
>;

/** The extension: the default order, the appended key, `move` and `rekey`. */
function orderingOf(config: OrderingConfig): unknown {
  // Checked against the schema the extension is applied to, once per schema.
  const admitted = new WeakMap<Schema, readonly Ordered[]>();
  const admittedFor = (schema: Schema) => {
    const known = admitted.get(schema) ?? admit(schema, config);
    admitted.set(schema, known);
    return known;
  };
  // Built against no client: `ordering`'s own signature types what it adds.
  return extension(
    NAME,
    defaults<Untyped, (schema: Schema) => object>((schema) =>
      Object.fromEntries(
        admittedFor(schema).map(({ name, key, within }) => [
          name,
          {
            orderBy: [...within, key].map((field) => ({
              [field]: "asc" as const,
            })),
            create: { [key]: appendKey(within) },
          },
        ])
      )
    ),
    modelMethods((scope): object =>
      Object.fromEntries(
        admittedFor(scope.$schema).map((ordered) => [
          ordered.name,
          methods(ordered),
        ])
      )
    )
  );
}

/**
 * `{ models }`, or before 1.9.1 the models themselves: a model's entry holds
 * strings (`key`), never only entries, so a model named `models` is one.
 */
function isEnvelope<Config extends OrderingConfig>(
  given: Config | { readonly models: Config }
): given is { readonly models: Config } {
  return (
    Object.keys(given).length === 1 &&
    "models" in given &&
    isRecord(given.models) &&
    Object.values(given.models).every(isRecord)
  );
}

/**
 * Order the members of lists: `client.$extends(ordering({ models: { card: {
 * key: "rank", within: ["columnId"] } } }))`. One step, applied in any order
 * with the other extensions.
 */
// biome-ignore lint/style/useUnifiedTypeSignatures: one signature over both forms would infer Config from each.
export function ordering<
  T extends AnyTarget,
  const Config extends OrderingConfig,
>(config: {
  readonly models: Config &
    OrderingModelsOf<T> &
    NoInfer<KnownModels<Config, T>>;
}): Extension<T, OrderingFacts<T, Config>>;
/** The models as the whole argument, the form before 1.9.1, still accepted: write `ordering({ models: { … } })`, as `softDelete` and `permissions` take theirs. */
export function ordering<
  T extends AnyTarget,
  const Config extends OrderingConfig,
>(
  config: Config & OrderingModelsOf<T> & NoInfer<KnownModels<Config, T>>
): Extension<T, OrderingFacts<T, Config>>;
export function ordering(
  given: OrderingConfig | { readonly models: OrderingConfig }
): unknown {
  return orderingOf(isEnvelope(given) ? given.models : given);
}
