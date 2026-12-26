/**
 * One write of a program. The engine's own write path says which statements it
 * takes, over tokens; what reads its row, for the answer and for the steps
 * after, is stated here, where each statement knows only its database.
 */
import {
  type PreparedProjection,
  readUpdate,
} from "@query-engine/raptor3/shared/query";
import { Parameter } from "@query-engine/raptor3/shared/row-scope";
import type {
  Arguments,
  EngineSchema,
  Input,
} from "@query-engine/raptor3/shared/schema";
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
import type { Asked } from "./compile";
import type { Extended } from "./extension";
import { callInstant, generated, put, requireWritable } from "./payload";
import { columnOf } from "./samples";
import type { Kept, Script } from "./script";
import { Branch } from "./statement";
import { Ref, refuse, Token, tokensIn } from "./token";
import type { PlanAnswer } from "./types";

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
  override asks(
    asked: Parameters<Writer["asks"]>[0],
    believed: Parameters<Writer["asks"]>[1]
  ): Statement {
    return super.asks(asked, believed, false, this.#step.step.holds);
  }
  override one(...args: Parameters<Writer["one"]>) {
    const query = this.#step.script.plan.unsent(() => super.one(...args));
    this.#step.unsent.add(query.sql);
    return query;
  }
  override insert(
    ...args: Parameters<Writer["insert"]>
  ): Statement | Promise<Statement> {
    const [model, rows, relation] = args;
    const [values] = rows;
    this.#writes(tableOf(model), false);
    this.#undecided(rows);
    return after(super.insert(...args), (statement) =>
      relation === undefined ? this.#rooted(statement, values!) : statement
    );
  }
  override update(
    question: Question,
    values: Input,
    ...rest: [
      keys?: readonly Input[],
      projection?: PreparedProjection,
      counted?: boolean,
    ]
  ): Statement | Promise<Statement> {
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
  override either(
    ...args: Parameters<Writer["either"]>
  ): Statement | Promise<Statement> {
    this.#writes(tableOf(args[0].model), true);
    return after(super.either(...args), (statement) => {
      // The INSERT it is made of is no statement of its own.
      this.#step.roots.length = 0;
      return this.#rooted(statement, args[2]);
    });
  }
  override link(
    ...args: Parameters<Writer["link"]>
  ): ReturnType<Writer["link"]> {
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
  /** The call's own instant, as `field` of `model` holds it. */
  #instant(model: AnyModel, field: string): Token {
    const { reader } = this.#step.script;
    return callInstant(
      columnOf(reader.physical(model, field).scalar),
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
    return Object.fromEntries(
      Object.entries(values).map(([field, value]) => [
        field,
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
            ),
      ])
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
  const { index, asked } = step;
  const unheard = () =>
    refuse(
      `Step ${index} ('${asked.model}.${asked.operation}') cannot compile into a program: it must read the database before writing.`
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

/** The values of a key `where` names one row by, none of them a field of `moved`. */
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
      values.every((value) => value !== undefined && !isPlain(value)) &&
      !fields.some((field) => field in moved)
    )
      return Object.fromEntries(
        fields.map((field, index) => [field, values[index]])
      );
  }
  return undefined;
}

/** What a row holds of `kept`'s field, kept for the steps after. */
const captured = (
  { script }: StepContext,
  model: AnyModel,
  key: Input,
  kept: Kept
): Sql =>
  script.store(
    model,
    kept,
    script.reader.locatedValue(
      model,
      kept.field,
      script.reader.includeIdentities(model, [key])
    )
  );

/** The operations whose answer is every row they wrote, or how many. */
const MANY: ReadonlySet<string> = new Set([
  "createMany",
  "updateMany",
  "deleteMany",
]);

/** The fields that name one row of `step`'s model. */
function keysOf(
  { index, asked, model }: Step,
  schema: EngineSchema
): readonly string[] {
  const keys = schema.keys(model);
  return keys.length > 0
    ? keys
    : refuse(
        `Step ${index} ('${asked.model}.${asked.operation}') cannot compile into a program: its model has no key.`
      );
}

/** What an update stating `data` writes of the rows it takes, where it writes any. */
const writesOf = (
  model: AnyModel,
  data: Input,
  set: Input
): readonly string[] | undefined =>
  Object.keys(set).length > 0
    ? model["~"].scalarFieldNames.filter((field) => data[field] !== undefined)
    : undefined;

/** What each operation of one row does to it. */
const EFFECTS = {
  create: "insert",
  update: "update",
  upsert: "update",
  delete: "delete",
} as const;

/** Writes `step` into `script`, and says what the call answers where it does. */
export function writeStep(script: Script, step: Step): PlanAnswer | undefined {
  const context = new StepContext(script, step);
  return MANY.has(step.asked.verb)
    ? writeMany(script, step, context)
    : writeOne(script, step, context);
}

function writeMany(
  script: Script,
  step: Step,
  context: StepContext
): PlanAnswer | undefined {
  const { asked, model, args, said, answers, reader } = step;
  const { operation } = asked;
  const select = args.select as Input | undefined;
  if (Array.isArray(args.data) && args.data.length === 0)
    refuse(
      `Step ${step.index} ('${asked.model}.${operation}') writes nothing: its \`data\` is empty.`
    );
  const statements = handed(step, context, (store) =>
    new Verbs(store)[operation as "createMany"](model, args, said)
  );
  const { roots } = context;
  const [root] = roots;
  const writes = statements.filter(({ premise }) => !premise);
  if (answers && (writes.length > 1 || !root))
    refuse(
      `A program cannot answer with '${asked.model}.${operation}' here: it takes several statements (for example, differing row fields, nested writes, or field read gates). Return another step or leave the step unanswered.`
    );
  const projection =
    answers && select ? reader.prepareProjection(model, { select }) : undefined;
  let at = 0;
  for (const statement of statements) {
    const written = script.write(
      projection && !statement.premise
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
  if (projection) return { step: at, as: "many", shape: projection.shape };
  return {
    step: at,
    as: "count",
    count:
      operation !== "createMany" &&
      reader.adapter.capabilities.countsCascadedChanges
        ? "rows"
        : "rowCount",
  };
}

function writeOne(
  script: Script,
  step: Step,
  context: StepContext
): PlanAnswer | undefined {
  const { index, asked, model, args, said, answers, only, reader } = step;
  const { operation, verb } = asked;
  const { plan } = script;
  const schema = reader.schema;
  const keys = keysOf(step, schema);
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

  // What names the row asks nothing of it but its key: the rest is read below.
  const own = {
    ...args,
    include: undefined,
    omit: undefined,
    select: Object.fromEntries(keys.map((field) => [field, true])),
  };
  const question: Question = { model, where: args.where, unique: true };
  // A row that is not there stops the program, unless the call hears it at once.
  let guarded = false;
  const single = (store: Store, asks: Partial<Question>, set?: Input) => {
    const takes = set ?? store.w.mks(model);
    guarded = !(
      only &&
      answerable(takes) &&
      (!takes || Object.keys(takes).length)
    );
    store.a(
      { ...question, ...asks, ...(guarded && { must: true }) },
      set,
      reader.adapter.capabilities.supportsReturning
        ? store.w.key(model)
        : undefined
    );
  };
  const statements = handed(step, context, (store) => {
    const related = (data: Input) =>
      model["~"].relationNames.some((name) => data[name] !== undefined);
    if (verb === "delete") return single(store, { intent: "delete" });
    const updating = (admitted: Input, stated: Input) => {
      const set = store.vl(model, "update", admitted, stated);
      const writes = writesOf(model, stated, set);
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
      return new Verbs(store)[verb as "create"](model, own, said);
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
  const moved = keys.filter((field) => field in written);
  if (step.read.size > 0 && verb === "update" && moved.length > 0)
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
    if (verb === "create") key = createdKey();
    else if (effect === "delete") key = keyIn(model, args.where!);
    else key = keyIn(model, args.where!, written) ?? movedKey();
  }
  function createdKey(): Input {
    return Object.fromEntries(
      keys.map((field) => {
        const value = written[field];
        if (value !== undefined) return [field, value];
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
        return [field, script.reference(index, model, one)];
      })
    );
  }
  /** The key of a row whose every name is written over: as it was, or as it is written. */
  function movedKey(): Input {
    if (verb === "upsert")
      return refuse(
        `Step ${index} ('${asked.model}.${operation}') cannot be read back: it writes over the key that names its row.`
      );
    const found = keyIn(model, args.where!)!;
    return Object.fromEntries(
      keys.map((field) => {
        if (field in written) {
          const update = readUpdate(written[field]);
          if (update.kind === "value") return [field, update.value];
          return refuse(
            `Step ${index} ('${asked.model}.${operation}') cannot be read back: it computes its key '${field}'.`
          );
        }
        const one = script.keep(field);
        before.push(captured(context, model, found, one));
        return [field, script.reference(index, model, one)];
      })
    );
  }

  // --- the statements ---
  const reads = (cte ? [] : kept)
    .filter((one) => one !== root?.kept)
    .map((one) => captured(context, model, key!, one));
  const answer = apart
    ? reader.select(model, {}, undefined, { identity: key!, projection })
    : undefined;
  let position = -1;
  const read = () => {
    for (const one of reads) script.add(one);
    if (answer) position = script.add(answer.sql);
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
    return script.returning(
      model,
      mutation,
      kept,
      folds
        ? {
            columns: schema
              .storedFields(model)
              .map((field) =>
                reader.adapter.identifiers.escape(
                  reader.columnName(model, field)
                )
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
  return {
    step: position,
    as: "first",
    shape: projection.shape,
    empty: null,
    ...((verb === "update" || verb === "delete") &&
      !guarded && { required: { model: asked.model, operation } }),
  };
}

/** Whether the database keeps `value` of a created row as it is written here. */
const isKnown = (model: AnyModel, field: string, value: unknown): boolean =>
  !(isSql(value) || value instanceof Ref) &&
  scalarsOf(model)[field]!["~"].nativeType === undefined;

/**
 * Writes a read of one row a program goes on from: the row must be there, and
 * it is held where a step writes its table. A `findFirst` is named by its key, so what is read of it after is
 * of the same row.
 */
export function readRow(script: Script, step: Step): PlanAnswer | undefined {
  const { index, asked, model, args, read, answers, reader } = step;
  const { plan } = script;
  const { adapter } = reader;
  const context = new StepContext(script, step);
  const keys = keysOf(step, reader.schema);
  if (args.distinct)
    refuse(
      `Step ${index} ('${asked.model}.${asked.operation}') cannot be held: \`distinct\` names no one row.`
    );
  const unique = asked.verb === "findUnique";
  let key = unique ? keyIn(model, args.where!) : undefined;
  const question: Question = {
    model,
    where: args.where,
    ...(unique && { unique }),
  };
  if (!key) {
    // Held where it is chosen: a row another call takes meanwhile is passed
    // over for the next, and none is told apart by the keys of two.
    const first = (fields: readonly string[]): Sql =>
      reader.select(
        model,
        {
          ...args,
          orderBy: args.orderBy ?? reader.defaultOrder(model),
          include: undefined,
          select: Object.fromEntries(fields.map((field) => [field, true])),
          take: Math.sign(args.take ?? 1),
        },
        undefined,
        {
          forUpdate: step.holds && adapter.capabilities.supportsRowLocks,
          purpose: "root",
        }
      ).sql;
    const kept = keys.map((field) => script.keep(field));
    if (plan.dialect === "postgresql")
      script.add(script.capturing(first(keys), kept));
    else
      for (const one of kept) {
        const found = sql`(${first([one.field])})`;
        const id = reader.identifier(model, one.field);
        script.add(
          script.store(
            model,
            one,
            // A read answers with the bytes of an identifier as text.
            id?.representation === "bytes"
              ? adapter.expressions.idCast(found, "bytes")
              : found
          )
        );
      }
    key = Object.fromEntries(
      kept.map((one) => [one.field, script.reference(index, model, one)])
    );
  }
  script.write(
    new StepWriter(context).asks(
      [[{ ...question, must: true }, unique ? undefined : key]],
      "presumed"
    ),
    asked.operation
  );
  const left = new Map<string, unknown>();
  for (const field of read) {
    let value = key[field];
    if (!(value instanceof Ref)) {
      const kept = script.keep(field);
      script.add(captured(context, model, key, kept));
      value = script.reference(index, model, kept);
    }
    left.set(field, value);
  }
  script.leave(index, left);
  if (!answers) return undefined;
  const projection = reader.prepareProjection(model, args);
  const { sql: row } = reader.select(model, {}, undefined, {
    identity: key,
    projection,
  });
  return {
    step: script.add(row),
    as: "first",
    shape: projection.shape,
    empty: null,
  };
}
