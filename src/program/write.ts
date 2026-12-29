/**
 * One write of a program. The engine's own write path says which statements it
 * takes, over tokens; what reads its row, for the answer and for the steps
 * after, is stated here, where each statement knows only its database.
 */
import {
  insertRowSeries,
  insertSelectRowSeries,
  type RowSeriesSql,
} from "@adapters/shared/standard-sql";
import {
  approximateOrder,
  type PreparedProjection,
  type Query,
  readUpdate,
} from "@query-engine/raptor3/shared/query";
import { Parameter } from "@query-engine/raptor3/shared/row-scope";
import type { Arguments, Input } from "@query-engine/raptor3/shared/schema";
import { SqlOperationContext } from "@query-engine/raptor3/shared/sql-operation-context";
import {
  isPlain,
  nameOf,
  scalarsOf,
  tableOf,
} from "@query-engine/raptor3/shared/terms";
import type { Statement } from "@query-engine/raptor3/write/send";
import {
  after,
  type Junction,
  type Linked,
  type Question,
  Writer,
} from "@query-engine/raptor3/write/statements";
import { Store, UNHEARD } from "@query-engine/raptor3/write/store";
import { Verbs } from "@query-engine/raptor3/write/verbs";
import { type AnyModel, getModelKeyCatalog } from "@schema/model";
import { isSql, Sql, sql } from "@sql";
import { planShape } from "./compact";
import type { Asked } from "./compile";
import type { Extended } from "./extension";
import { callInstant, generated, put, requireWritable } from "./payload";
import type { ProgramQueries } from "./queries";
import type { Kept, Script } from "./script";
import { Branch } from "./statement";
import { refuseStep } from "./step";
import {
  type CompiledRowSeries,
  mapValues,
  Ref,
  refuse,
  Token,
  tokensIn,
} from "./token";
import type { PlanLeafAnswer } from "./types";

/** The write of the row a step names, which every other of its writes goes with. */
interface RootWrite {
  readonly statement: Statement;
  /** What it writes, by field: of a row removed, nothing. */
  readonly values: Input;
  /** The key it generates, where a statement after it already asks for it. */
  kept?: Kept;
}

/** What a step written is asked for. */
export interface Step
  extends Pick<Extended, "said" | "reader" | "scope" | "stamps"> {
  readonly index: number;
  readonly asked: Asked;
  readonly model: AnyModel;
  /** What was {@link said} of it, admitted, tokens in both. */
  readonly args: Arguments;
  /** Admitted row series when `verb === "createMany"` uses `each()`. */
  readonly series?: CompiledRowSeries;
  /** The fields later steps read of its row. */
  readonly read: ReadonlySet<string>;
  readonly answers: boolean;
  /** It is the whole program. */
  readonly only: boolean;
  /** Whether a guard holds the rows it finds: where a step writes their table. */
  readonly holds: boolean;
}

/** A statement the program has no use for: it answers with what only a dialogue hears. */
const UNSENT = sql.raw("");

/** The engine's view of one step: it writes statements, and none is sent. */
class StepContext extends SqlOperationContext {
  readonly script: Script;
  readonly step: Step;
  readonly roots: RootWrite[] = [];
  readonly unsent = new Set<Sql>([UNSENT]);
  override readonly backend = {
    writer: StepWriter,
  } as unknown as SqlOperationContext["backend"];

  constructor(script: Script, step: Step) {
    const { asked, model, scope } = step;
    super(
      script.reader.schema,
      script.driver,
      nameOf(model),
      asked.verb,
      undefined,
      true,
      undefined,
      scope
    );
    this.script = script;
    this.step = step;
  }
  override get queries() {
    return this.step.reader;
  }
  /** A write is left bare: what its row answers is asked of it once every step is known. */
  override answering(_model: AnyModel, statement: Sql): Sql {
    return statement;
  }
  /** What a statement answers with it reads as it was before it: no choice may read the table it writes. */
  override answersInStatement(
    ...asked: Parameters<SqlOperationContext["answersInStatement"]>
  ): boolean {
    const [model, projection] = asked;
    if (!super.answersInStatement(...asked)) return false;
    const { queries } = this;
    const table = tableOf(model);
    const name = Sql.leafText(queries.adapter.identifiers.escape(table))!;
    return !queries
      .lowerProjection(projection, table)
      .some((column) => varies(column, name));
  }
  /** `statement`, answering with the row it writes. */
  folded(model: AnyModel, statement: Sql, projection: PreparedProjection): Sql {
    return super.answering(model, statement, projection);
  }
}

/** Whether a form `statement` may take reads the table `name`. */
const varies = (statement: Sql, name: string, chosen = false): boolean => {
  const { strings, values } = Sql.peek(statement);
  return (
    // A name before a dot is of the row written, which is there to read.
    (chosen &&
      strings.some((text) => text.replaceAll(`${name}.`, "").includes(name))) ||
    values.some(
      (value) =>
        value instanceof Branch &&
        Object.values(value.arms).some((arm) => varies(arm, name, true))
    )
  );
};

const isRoot = ({ member, through }: Question): boolean => !(member || through);

class StepWriter extends Writer {
  get #step(): StepContext {
    return this.operation as StepContext;
  }
  #rooted(statement: Statement, values: Input): Statement {
    if (statement.sql !== UNSENT) this.#step.roots.push({ statement, values });
    return statement;
  }
  /** `table` is written, and read where the statement names its rows. */
  #writes(table: string, reads: boolean): void {
    const { plan } = this.#step.script;
    plan.writeTables.add(table);
    if (reads) plan.readTables.add(table);
  }
  /** The rows a guard finds are held until the program ends, where it writes them. */
  override asks(...[asked, believed]: Parameters<Writer["asks"]>): Statement {
    return super.asks(asked, believed, false, this.#step.step.holds);
  }
  override one(...args: Parameters<Writer["one"]>) {
    const query = this.#step.script.plan.unsent(() => super.one(...args));
    this.#step.unsent.add(query.sql);
    return query;
  }
  override insert(...args: Parameters<Writer["insert"]>) {
    const [model, rows, relation] = args;
    this.#writes(tableOf(model), false);
    this.#undecided(rows);
    return after(super.insert(...args), (statement) =>
      relation === undefined ? this.#rooted(statement, rows[0]!) : statement
    );
  }
  override update(
    ...[question, values, ...rest]: Parameters<Writer["update"]>
  ) {
    const set =
      question.intent === "join"
        ? this.#generated(question.model, values)
        : values;
    this.#undecided([set]);
    // A step may say nothing to write of a row it needs there.
    const writes = Object.keys(set).length > 0;
    if (writes) this.#writes(tableOf(question.model), true);
    return after(super.update(question, set, ...rest), (statement) =>
      isRoot(question)
        ? this.#rooted(writes ? statement : { ...statement, sql: UNSENT }, set)
        : statement
    );
  }
  override remove(...args: Parameters<Writer["remove"]>): Statement {
    const statement = super.remove(...args);
    this.#writes(tableOf(args[0].model), true);
    return isRoot(args[0]) ? this.#rooted(statement, {}) : statement;
  }
  override either(...args: Parameters<Writer["either"]>) {
    this.#writes(tableOf(args[0].model), true);
    return after(super.either(...args), (statement) => {
      // The INSERT it is made of is no statement of its own.
      this.#step.roots.length = 0;
      return this.#rooted(statement, args[2]);
    });
  }
  override link(...args: Parameters<Writer["link"]>) {
    this.#writes(args[0].table, false);
    return super.link(...args);
  }
  override unlink(...args: Parameters<Writer["unlink"]>): Statement {
    this.#writes(args[0].table, true);
    return super.unlink(...args);
  }
  /** Tells what judges `rows` which of their fields an input may null. */
  #undecided(rows: readonly Input[]): void {
    this.#step.queries.nullable = new Set(
      rows.flatMap((row) =>
        Object.keys(row).filter((field) =>
          tokensIn(row[field]).some(({ facts }) => facts.nullable)
        )
      )
    );
  }
  /** Exposes `#undecided` for structural `each()` createMany lowering. */
  markUndecided(rows: readonly Input[]): void {
    this.#undecided(rows);
  }
  /** Exposes protected `Writer.computed` for structural `each()` createMany lowering. */
  resolveComputed(model: AnyModel, rows: Input[]): Input[] | Promise<Input[]> {
    return this.computed(model, rows);
  }
  /** The call's own instant, as `field` of `model` holds it. */
  #instant(model: AnyModel, field: string): Token {
    const { reader } = this.#step.script;
    return callInstant(
      reader.columnOf(reader.physical(model, field).scalar),
      `${nameOf(model)}.${field}`
    );
  }
  /** What the extensions write of a row, which the engine was given samples of. */
  override values(...given: Parameters<Writer["values"]>): Input {
    const [model, kind, , raw = {}, takes = {}] = given;
    const values = super.values(...given);
    const { script, step } = this.#step;
    const stamps = step.stamps?.get(nameOf(model))?.[kind] ?? {};
    for (const [field, value] of Object.entries(stamps)) {
      if (raw[field] !== undefined || takes[field] !== undefined) continue;
      if (value instanceof Parameter)
        put(values, field, this.#instant(model, field));
      if (!(value instanceof Token)) continue;
      requireWritable(script.plan, [value, model, field], kind === "update");
      put(values, field, value);
    }
    return values;
  }
  /** What a row takes instead of going, in the call's own instant. */
  override mks(model: AnyModel): Input | undefined {
    const marks = super.mks(model);
    if (!marks) return undefined;
    const { scope, stamps } = this.#step.step;
    const { at, assign } = scope!.rows.tombstones!.get(nameOf(model))!;
    const taken = this.#generated(model, marks, {
      ...stamps?.get(nameOf(model))?.update,
      ...assign,
      ...(at && { [at]: true }),
    });
    if (at) put(taken, at, this.#instant(model, at));
    return taken;
  }
  /** What the engine generated of a row it reaches through a relation, generated by each call. */
  #generated(model: AnyModel, values: Input, said: Input = {}): Input {
    const { step, script } = this.#step;
    return mapValues(values, (value, field) =>
      field in said ||
      value instanceof Token ||
      !scalarsOf(model)[field]!["~"].state.hasDefault
        ? value
        : generated(
            step.index,
            script.reader,
            model,
            field,
            `${nameOf(model)}.${field}`,
            value
          )
    );
  }
  protected override linked(
    edge: Junction,
    columns: readonly string[],
    through?: Input
  ): Linked | Promise<Linked> {
    const { model } = edge.declared!;
    return after(super.linked(edge, columns, through), ({ row, sets }) => ({
      row: this.#generated(model, row, through),
      ...(sets && { sets: this.#generated(model, sets, through) }),
    }));
  }
  /** References go to the program's own place, opened and closed once for them all. */
  override scr(_id: string, model: AnyModel) {
    return { open: [], close: { sql: UNSENT, model } };
  }
  override kpt(
    _scratch: string,
    _name: string,
    fields: readonly string[],
    insert: Statement
  ): ReturnType<Writer["kpt"]> {
    const { script, step, roots } = this.#step;
    const { model } = insert;
    const [field] = fields;
    if (!field || fields.length > 1 || !isIncremented(model, field))
      return undefined;
    const kept = script.keep(field);
    const root = roots.find(({ statement }) => statement === insert);
    if (root) root.kept = kept;
    return {
      statements: script
        .inserting(model, insert.sql, kept)
        // The first is the insert itself, and what stops it is its own.
        .map((statement, at) =>
          at === 0 ? { ...insert, sql: statement } : { model, sql: statement }
        ),
      value: script.reference(step.index, model, kept).read,
    };
  }
}

const isIncremented = (model: AnyModel, field: string): boolean =>
  scalarsOf(model)[field]?.["~"].state.autoGenerate?.kind === "increment";

/** The statements `work` takes, refused where it must hear the database first. */
function handed(
  step: Step,
  context: StepContext,
  work: (store: Store) => void
): Statement[] {
  const unheard = () =>
    refuseStep(
      step,
      "cannot compile into a program: it must read the database before writing"
    );
  const store = new Store(context, {
    holds: false,
    send: unheard,
    end: unheard,
  });
  let written: ReturnType<typeof store.pr<never>>;
  try {
    written = store.pr(() => {
      context.roots.length = 0;
      work(store);
      return unheard;
    });
  } catch (error) {
    if (error === UNHEARD) return unheard();
    throw error;
  }
  if (written instanceof Promise) {
    // It went on to ask, and nothing answers.
    written.catch(() => undefined);
    return unheard();
  }
  return written.statements.filter(({ sql }) => !context.unsent.has(sql));
}

/** The values of a key `where` names one row by unconditionally, none of them a field of `moved`. */
function keyIn(
  model: AnyModel,
  where: Input,
  moved: Input = {}
): Input | undefined {
  for (const { name, fields } of getModelKeyCatalog(model).addressableKeys) {
    const held = name ? where[name] : where;
    if (!isPlain(held)) continue;
    const values = fields.map((field) => held[field]);
    if (
      values.every(
        (value) =>
          value !== undefined &&
          !isPlain(value) &&
          !(value instanceof Token && value.facts.optional)
      ) &&
      !fields.some((field) => field in moved)
    )
      return Object.fromEntries(
        fields.map((field, index) => [field, values[index]])
      );
  }
  return undefined;
}

/** Every one of `fields`, selected. */
const selecting = (fields: readonly string[]): Input =>
  Object.fromEntries(fields.map((field) => [field, true]));

/** The fields that name one row of `step`'s model. */
function keysOf(step: Step): readonly string[] {
  const keys = step.reader.schema.keys(step.model);
  return keys.length > 0
    ? keys
    : refuseStep(step, "cannot compile into a program: its model has no key");
}

/** What each operation of one row does to it. */
const EFFECTS = {
  create: "insert",
  update: "update",
  upsert: "update",
  delete: "delete",
} as const;

/** Lowering outcome of one step: its answer shape plus whether it relies on post-commit decoder refusal. */
export interface StepResult {
  readonly answer: PlanLeafAnswer;
  readonly deferredRefusal?: true;
}

/** Writes `step` into `script`, and says what the call answers where it does. */
export function writeStep(script: Script, step: Step): StepResult | undefined {
  const context = new StepContext(script, step);
  return step.asked.verb.endsWith("Many")
    ? writeMany(script, step, context)
    : writeOne(script, step, context);
}

const SERIES_MARKER = Symbol("series");
const MARKER_SQL = new Sql(["", ""], [SERIES_MARKER]);

function foldSeries(
  context: StepContext,
  model: AnyModel,
  series: RowSeriesSql,
  projection: PreparedProjection
): RowSeriesSql {
  const wrapped = Sql.peek(context.folded(model, MARKER_SQL, projection));
  const at = wrapped.values.indexOf(SERIES_MARKER);
  const left = new Sql(
    wrapped.strings.slice(0, at + 1),
    wrapped.values.slice(0, at)
  );
  const right = new Sql(
    wrapped.strings.slice(at + 1),
    wrapped.values.slice(at + 1)
  );
  return {
    ...series,
    prefix: sql`${left}${series.prefix}`,
    suffix: sql`${series.suffix}${right}`,
  };
}

function writeRowSeries(
  script: Script,
  step: Step,
  context: StepContext,
  series: CompiledRowSeries
): StepResult | undefined {
  const { asked, model, args, answers, reader } = step;
  const { operation } = asked;
  const { adapter } = reader;
  const { mutations } = adapter;
  const skips = args.skipDuplicates === true;
  if (skips && mutations.skipDuplicatesStrategy !== "sql")
    refuseStep(
      step,
      "cannot compile `skipDuplicates` with `each()` on this database: it must retry row by row"
    );
  const select = args.select as Input | undefined;
  const projection = select
    ? reader.prepareProjection(model, { select })
    : undefined;
  if (projection && !context.answersInStatement(model, projection, "insert"))
    refuseStep(
      step,
      "cannot answer with `select` on `each()` here: this database cannot return inserted rows in one statement"
    );
  const writer = new StepWriter(context);
  const row = writer.values(model, "create", series.row!, series.template);
  const computed = writer.resolveComputed(model, [row]);
  if (computed instanceof Promise) {
    computed.catch(() => undefined);
    return refuseStep(
      step,
      "cannot compile into a program: it must read the database before writing"
    );
  }
  const [resolved] = computed;
  const fields = Object.keys(resolved!);
  if (fields.length === 0)
    refuseStep(
      step,
      "writes no fields: every `each()` row must write at least one column"
    );
  const table = tableOf(model);
  script.plan.writeTables.add(table);
  writer.markUndecided([resolved!]);

  let readsTarget = false;
  const observe = <T>(lower: () => T): T => {
    const saved = script.plan.readTables;
    const inner = new Set<string>();
    script.plan.readTables = inner;
    try {
      return lower();
    } finally {
      script.plan.readTables = saved;
      for (const readTable of inner) saved.add(readTable);
      if (inner.has(table)) readsTarget = true;
    }
  };

  const judged = reader.domain?.judge?.insertedSeries(
    reader,
    context,
    model,
    fields,
    resolved!,
    observe
  );
  const skip = skips
    ? mutations.skipDuplicates(reader.columnName(model, fields[0]!))
    : undefined;
  const columns = fields.map((field) => reader.columnName(model, field));
  let sqlSeries: RowSeriesSql;
  if (judged) {
    sqlSeries = insertSelectRowSeries(
      adapter.identifiers.escape,
      reader.table(model),
      columns,
      judged.series,
      skip?.prefix
    );
  } else {
    const cells = fields.map((field) =>
      reader.fieldValue(model, field, resolved![field])
    );
    sqlSeries = insertRowSeries(
      adapter.identifiers.escape,
      reader.table(model),
      columns,
      cells,
      skip?.prefix
    );
  }
  if (skip?.suffix)
    sqlSeries = {
      ...sqlSeries,
      suffix: sql`${sqlSeries.suffix} ${skip.suffix}`,
    };
  if (projection && answers)
    sqlSeries = foldSeries(context, model, sqlSeries, projection);
  const at = script.addRepeated(
    series.slot,
    sqlSeries,
    judged && { model, stops: judged.stops, operation },
    readsTarget
  );
  if (!answers) return undefined;
  if (projection)
    return {
      answer: { step: at, as: "many", shape: planShape(projection.shape) },
    };
  return { answer: { step: at, as: "count", count: "rowCount" } };
}

function writeMany(
  script: Script,
  step: Step,
  context: StepContext
): StepResult | undefined {
  const { asked, model, args, said, answers, reader, series } = step;
  const { operation } = asked;
  if (series) return writeRowSeries(script, step, context, series);
  const select = args.select as Input | undefined;
  if (Array.isArray(args.data) && args.data.length === 0)
    refuseStep(step, "writes nothing: its `data` is empty");
  const statements = handed(step, context, (store) =>
    new Verbs(store)[operation as "createMany"](model, args, said)
  );
  const writes = statements.filter(({ premise }) => !premise);
  if (answers && (writes.length > 1 || context.roots.length === 0))
    refuse(
      `A program cannot answer with '${asked.model}.${operation}' here: it takes several statements (for example, differing row fields, nested writes, or field read gates). Return another step or leave the step unanswered.`
    );
  const projection =
    answers && select ? reader.prepareProjection(model, { select }) : undefined;
  let at = 0;
  for (const statement of statements) {
    const folds = projection && !statement.premise;
    const written = script.write(
      folds
        ? {
            ...statement,
            sql: context.folded(model, statement.sql, projection),
          }
        : statement,
      operation
    );
    if (!statement.premise) at = written;
  }
  if (!answers) return undefined;
  if (projection)
    return {
      answer: { step: at, as: "many", shape: planShape(projection.shape) },
    };
  const returned =
    operation !== "createMany" &&
    reader.adapter.capabilities.countsCascadedChanges;
  return {
    answer: { step: at, as: "count", count: returned ? "rows" : "rowCount" },
  };
}

function writeOne(
  script: Script,
  step: Step,
  context: StepContext
): StepResult | undefined {
  const { index, asked, model, args, said, answers, only, reader } = step;
  const { operation, verb } = asked;
  const { plan } = script;
  const keys = keysOf(step);
  const projection = answers
    ? reader.prepareProjection(model, args)
    : undefined;
  /** The row stays, and takes what says it is gone. */
  const keeps =
    verb === "delete" &&
    step.scope?.rows.tombstones?.has(nameOf(model)) === true;
  const effect = keeps ? "update" : EFFECTS[verb as keyof typeof EFFECTS];
  const answerable = (written?: Input): boolean =>
    projection !== undefined &&
    context.answersInStatement(model, projection, effect, written);

  // A row that is not there stops the program, unless the call hears it at once.
  let guarded = false;
  const question: Question = { model, where: args.where, unique: true };
  const single = (store: Store, asks: Partial<Question>, set?: Input) => {
    const takes = set ?? store.w.mks(model);
    const writes = !takes || Object.keys(takes).length > 0;
    guarded = !(only && answerable(takes) && writes);
    store.a(
      { ...question, ...asks, ...(guarded && { must: true }) },
      set,
      reader.adapter.capabilities.supportsReturning
        ? store.w.key(model)
        : undefined
    );
  };
  const related = (data: Input) =>
    model["~"].relationNames.some((name) => data[name] !== undefined);
  const statements = handed(step, context, (store) => {
    if (verb === "delete") return single(store, { intent: "delete" });
    /** The question and the values of an update that states `stated`. */
    const updating = (admitted: Input, stated: Input) => {
      const set = store.vl(model, "update", admitted, stated);
      const writes =
        Object.keys(set).length > 0
          ? model["~"].scalarFieldNames.filter(
              (field) => stated[field] !== undefined
            )
          : undefined;
      return [{ intent: "update" as const, writes }, set] as const;
    };
    if (verb === "update" && !related(args.data))
      return single(store, ...updating(args.data, said.data as Input));
    guarded = verb === "update";
    // An INSERT whose row nobody reads need not say which it is.
    if (
      verb === "create" &&
      !(answers || step.read.size > 0 || related(args.data))
    )
      return store.sk(
        model,
        [[args.data, said.data as Input]],
        undefined,
        false
      );
    if (verb !== "upsert")
      return new Verbs(store)[verb as "create"](
        model,
        // What names the row asks nothing of it but its key: the rest is read below.
        {
          ...args,
          include: undefined,
          omit: undefined,
          select: selecting(keys),
        },
        said
      );
    // Another way than one statement reads the row first.
    const create = args.create!;
    const [asks, set] = updating(args.update!, said.update as Input);
    if (
      related(create) ||
      related(args.update!) ||
      args.targetWhere ||
      args.setWhere ||
      !store.e(
        { ...question, ...asks },
        create,
        said.create as Input,
        set,
        store.w.key(model)
      )
    )
      throw UNHEARD;
  });
  // The one statement of an upsert finds its row by the values it creates.
  if (verb === "upsert")
    for (const token of tokensIn(args.where)) plan.place(token);

  const root = context.roots.at(-1);
  const written = root?.values ?? {};
  const last =
    root !== undefined && statements.at(-1)?.sql === root.statement.sql;
  const folds = last && answerable(verb === "create" ? undefined : written);

  // --- what later steps read ---
  const left = new Map<string, unknown>();
  const kept: Kept[] = [];
  if (
    step.read.size > 0 &&
    verb === "update" &&
    keys.some((field) => field in written)
  )
    refuse(
      `Cannot reference step ${index}: an update that modifies its primary key cannot be referenced by a later step.`
    );
  for (const field of step.read) {
    const value = verb === "create" ? written[field] : undefined;
    if (value !== undefined && isKnown(model, field, value))
      left.set(field, value);
    else
      kept.push(root?.kept?.field === field ? root.kept : script.keep(field));
  }

  // --- how the row is named after it is written ---
  const cte = plan.dialect === "postgresql" && last;
  const before: Sql[] = [];
  const behind: Sql[] = [];
  let key: Input | undefined;
  const apart = projection !== undefined && !folds;
  if (apart || (kept.length > 0 && !cte)) {
    if (verb === "create") key = named(createdKey);
    else if (effect === "delete") key = keyIn(model, args.where!);
    else key = keyIn(model, args.where!, written) ?? movedKey();
  }
  function named(of: (field: string) => unknown): Input {
    return Object.fromEntries(keys.map((field) => [field, of(field)]));
  }
  function createdKey(field: string): unknown {
    if (written[field] !== undefined) return written[field];
    // What a row is created without, its database increments.
    let one = root!.kept ?? kept.find((each) => each.field === field);
    if (!one) {
      one = script.keep(field);
      if (cte) kept.push(one);
    }
    if (!(root!.kept || cte)) {
      const [, store] = script.inserting(model, UNSENT, one);
      behind.push(store!);
      root!.kept = one;
    }
    return script.reference(index, model, one);
  }
  /** The key of a row whose every name is written over: as it was, or as it is written. */
  function movedKey(): Input {
    if (verb === "upsert")
      refuseStep(
        step,
        "cannot be read back: it writes over the key that names its row"
      );
    const found = keyIn(model, args.where!)!;
    return named((field) => {
      if (field in written) {
        const update = readUpdate(written[field]);
        return update.kind === "value"
          ? update.value
          : refuseStep(
              step,
              `cannot be read back: it computes its key '${field}'`
            );
      }
      const one = script.keep(field);
      before.push(script.capture(model, found, one));
      return script.reference(index, model, one);
    });
  }

  // --- the statements ---
  const reads = (cte ? [] : kept)
    .filter((one) => one !== root?.kept)
    .map((one) => script.capture(model, key!, one));
  const answer = apart ? rowAt(reader, model, key!, projection) : undefined;
  let position = -1;
  const read = () => {
    for (const one of reads) script.add(one);
    if (answer) position = script.add(answer);
  };
  for (const statement of statements) {
    if (statement.sql !== root?.statement.sql) {
      script.write(statement, operation);
      continue;
    }
    for (const one of before) script.add(one);
    if (effect === "delete") read();
    const at = script.write(
      { ...statement, sql: rootSql(statement.sql) },
      operation
    );
    if (folds) position = at;
    for (const one of behind) script.add(one);
  }
  function rootSql(mutation: Sql): Sql {
    if (!(cte && kept.length > 0))
      return folds ? context.folded(model, mutation, projection!) : mutation;
    const { identifiers } = reader.adapter;
    return script.returning(
      model,
      mutation,
      kept,
      folds
        ? {
            columns: reader.schema
              .storedFields(model)
              .map((field) =>
                identifiers.escape(reader.columnName(model, field))
              ),
            // A program shares no relation body: its SELECT opens no `WITH`.
            select: (source) =>
              reader.select(model, {}, undefined, { projection, source }).sql,
          }
        : undefined
    );
  }
  if (effect !== "delete") read();
  for (const one of kept)
    left.set(one.field, script.reference(index, model, one));
  script.leave(index, left);
  if (!projection) return undefined;
  const decoderRequired = (verb === "update" || verb === "delete") && !guarded;
  return {
    answer: {
      step: position,
      as: "first",
      shape: planShape(projection.shape),
      empty: null,
      ...(decoderRequired && { required: { model: asked.model, operation } }),
    },
    ...(decoderRequired && { deferredRefusal: true }),
  };
}

/** Reads the row `key` names, as `projection` says. */
const rowAt = (
  reader: ProgramQueries,
  model: AnyModel,
  key: Input,
  projection: PreparedProjection
): Sql =>
  reader.select(model, {}, undefined, { identity: key, projection }).sql;

/** Whether `projection` computes search/vector fields that cannot project off a raw CTE row. */
const hasSearchProjection = (projection: PreparedProjection): boolean =>
  projection.fields.some(
    (field) => field.kind === "distance" || field.kind === "relevance"
  );

/** Whether the database keeps `value` of a created row as it is written here. */
const isKnown = (model: AnyModel, field: string, value: unknown): boolean =>
  !(isSql(value) || value instanceof Ref) &&
  scalarsOf(model)[field]!["~"].nativeType === undefined;

/** Scalar kinds where PostgreSQL `=` guarantees identical stored values. */
const EXACT_EQ_TYPES: ReadonlySet<string> = new Set([
  "int",
  "bigint",
  "boolean",
  "enum",
]);

/** Whether a PostgreSQL unique lookup on `field` proves the stored value equals `value`. */
const isExactKey = (model: AnyModel, field: string, value: unknown): boolean =>
  isKnown(model, field, value) &&
  EXACT_EQ_TYPES.has(scalarsOf(model)[field]!["~"].state.type);

/**
 * Writes a read of one row a program goes on from: the row must be there, and
 * it is held where a step writes its table. A `findFirst` is named by its key,
 * so what is read of it after is of the same row.
 */
export function readRow(script: Script, step: Step): StepResult | undefined {
  const { index, asked, model, args, answers, reader } = step;
  const { adapter } = reader;
  const keys = keysOf(step);
  if (args.distinct)
    refuseStep(step, "cannot be held: `distinct` names no one row");
  const unique = asked.verb === "findUnique";
  const lock = step.holds && adapter.capabilities.supportsRowLocks;
  const projection = answers
    ? reader.prepareProjection(model, args)
    : undefined;
  const orderBy = unique
    ? undefined
    : (args.orderBy ?? reader.defaultOrder(model));
  const take = unique ? 1 : Math.sign(args.take ?? 1);
  const approximate =
    !unique && approximateOrder("findFirst", args) !== undefined;
  const selector = unique
    ? reader.prepareSelector(model, args.where!, true)
    : undefined;
  const missingGuard = {
    model: asked.model,
    operation: asked.operation,
    kind: "notFound" as const,
    message: `${asked.operation} found no ${asked.model}.`,
  };

  if (script.plan.dialect === "postgresql") {
    const directKey = unique ? keyIn(model, args.where!) : undefined;
    const left = new Map<string, unknown>();
    const kept: Kept[] = [];
    for (const field of step.read) {
      if (
        directKey &&
        field in directKey &&
        isExactKey(model, field, directKey[field])
      )
        left.set(field, directKey[field]);
      else kept.push(script.keep(field));
    }
    const controls = {
      forUpdate: lock,
      purpose: "root" as const,
      approximate,
      ...(selector && { selector, unique: true }),
    };
    let at: number;
    if (kept.length === 0 && projection) {
      const base = reader.select(model, { ...args, orderBy, take }, undefined, {
        ...controls,
        projection,
      });
      at = script.addGuardedRead(
        base,
        missingGuard,
        (guard) =>
          script.authorizedRead(
            model,
            base.sql,
            [],
            guard,
            [],
            (source) => sql`SELECT * FROM ${adapter.identifiers.escape(source)}`
          ),
        true
      );
    } else if (kept.length > 0) {
      if (projection && hasSearchProjection(projection))
        refuseStep(
          step,
          "cannot both pass fields to later steps and select search/vector score fields"
        );
      const selectedFields = projection
        ? reader.schema.storedFields(model)
        : kept.map(({ field }) => field);
      const base = reader.rawSelect(
        model,
        {
          ...args,
          orderBy,
          include: undefined,
          omit: undefined,
          select: undefined,
          take,
        },
        selectedFields,
        controls
      );
      const cols = selectedFields.map((field) =>
        adapter.identifiers.escape(reader.columnName(model, field))
      );
      at = script.addGuardedRead(
        base,
        missingGuard,
        (guard) =>
          script.authorizedRead(
            model,
            base.sql,
            cols,
            guard,
            kept,
            projection
              ? (source) =>
                  reader.select(model, {}, undefined, { projection, source })
                    .sql
              : undefined
          ),
        true
      );
    } else {
      const base = reader.rawSelect(
        model,
        {
          ...args,
          orderBy,
          include: undefined,
          omit: undefined,
          select: undefined,
          take,
        },
        keys,
        controls
      );
      at = script.addGuardedRead(
        base,
        missingGuard,
        (guard) => script.authorizedRead(model, base.sql, [], guard, []),
        true
      );
    }
    for (const one of kept)
      left.set(one.field, script.reference(index, model, one));
    script.leave(index, left);
    if (!projection) return undefined;
    return {
      answer: {
        step: at,
        as: "first",
        shape: planShape(projection.shape),
        empty: null,
        required: { model: asked.model, operation: asked.operation },
      },
    };
  }

  let key = unique ? keyIn(model, args.where!) : undefined;
  if (!key) {
    // Held where it is chosen: a row another call takes meanwhile is passed
    // over for the next, and none is told apart by the keys of two.
    const first = (fields: readonly string[]): Query =>
      reader.select(
        model,
        {
          ...args,
          orderBy,
          include: undefined,
          select: selecting(fields),
          take,
        },
        undefined,
        {
          forUpdate: lock,
          purpose: "root",
          approximate,
          ...(selector && { selector, unique: true }),
        }
      );
    const kept = keys.map((field) => script.keep(field));
    for (const one of kept) {
      const found = sql`(${first([one.field]).sql})`;
      const id = reader.identifier(model, one.field);
      // A read answers with the bytes of an identifier as text.
      const value =
        id?.representation === "bytes"
          ? adapter.expressions.idCast(found, "bytes")
          : found;
      script.add(script.store(model, one, value));
    }
    key = Object.fromEntries(
      kept.map((one) => [one.field, script.reference(index, model, one)])
    );
  }
  const question: Question = {
    model,
    where: args.where,
    ...(unique && { unique }),
    must: true,
  };
  script.write(
    new StepWriter(new StepContext(script, step)).asks(
      [[question, unique ? undefined : key]],
      "presumed"
    ),
    asked.operation
  );
  const authorized = reader.candidates(
    reader.andSelectors(model, [
      selector ?? reader.prepareSelector(model, args.where ?? {}),
      reader.includeIdentities(model, [key]),
    ]),
    "root"
  );
  const left = new Map<string, unknown>();
  for (const field of step.read) {
    let value = key[field];
    if (!(value instanceof Ref)) {
      const kept = script.keep(field);
      script.add(script.capture(model, key, kept, reader, authorized, lock));
      value = script.reference(index, model, kept);
    }
    left.set(field, value);
  }
  script.leave(index, left);
  if (!projection) return undefined;
  return {
    answer: {
      step: script.add(
        reader.select(model, {}, undefined, {
          selector: authorized,
          projection,
          forUpdate: lock,
        }).sql
      ),
      as: "first",
      shape: planShape(projection.shape),
      empty: null,
      required: { model: asked.model, operation: asked.operation },
    },
  };
}
