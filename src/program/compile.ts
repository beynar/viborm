/**
 * Compiles operations, described over holes, to one plan.
 *
 * Each is admitted and lowered by the library itself: its schemas admit it
 * with a {@link Token} where a value will stand, {@link ProgramQueries} is the
 * read compiler, and `write.ts` asks the engine for its writes.
 */
import type { WireDialect } from "@adapters/shared/wire-encode";
import { isStockSQLiteParser } from "@drivers/shared/sqlite-utils";
import type { QueryEngine } from "@query-engine/query-engine";
import { type Shape, shapeAsData } from "@query-engine/raptor3/shared/decoder";
import {
  type Arguments,
  entries,
  type Input,
  isReadOperation,
  type Operation,
  type ReadOperation,
} from "@query-engine/raptor3/shared/schema";
import { SqlQueries } from "@query-engine/raptor3/shared/sql-queries";
import { tableOf } from "@query-engine/raptor3/shared/terms";
import type { Scalar } from "@schema/scalars/base";
import { isUint8Array } from "@validation/value-guards";
import { type Extended, extending } from "./extension";
import { hashOf, rulesHash, schemaHash } from "./fingerprint";
import { Hole } from "./input";
import { admitWrite } from "./payload";
import { ProgramQueries, windowToken } from "./queries";
import { admitSlot } from "./run";
import { Script } from "./script";
import { type Declared, PlanState, tagged } from "./statement";
import { refuseStep, StepRef, stepOf } from "./step";
import { admitOperation, refuse, rewrite, Token, tokensIn } from "./token";
import type {
  CompiledPlan,
  InputSlot,
  PlanAnswer,
  PlanBody,
  PlanConst,
  ProgramTarget,
} from "./types";
import { readRow, type Step, writeStep } from "./write";

const DIALECTS: ReadonlySet<string> = new Set<WireDialect>([
  "postgresql",
  "sqlite",
  "mysql",
]);

const targetOf = (dialect: WireDialect, driverName: string): ProgramTarget => {
  if (dialect === "postgresql") return "pg";
  return driverName === "d1" ? "d1" : dialect;
};

/** Whether the order fuses several rankings, which reads its window into their depth. */
const isRanked = ({ orderBy }: Arguments): boolean =>
  entries(orderBy ?? {}).some((term) => term._rank !== undefined);

function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const member of Object.values(value)) frozen(member);
    Object.freeze(value);
  }
  return value;
}

function answerOf(
  { model, operation }: Asked,
  verb: ReadOperation,
  { take, select }: Arguments,
  shape: Shape,
  reader: ProgramQueries,
  step: number
): PlanAnswer {
  const all = { step, shape };
  switch (verb) {
    case "findMany": {
      const varied = windowToken(take);
      const reversed = varied
        ? reader.turning(varied)
        : take !== undefined && take < 0;
      return { ...all, as: "many", ...(reversed !== false && { reversed }) };
    }
    case "groupBy":
      return { ...all, as: "many" };
    case "findUnique":
    case "findFirst":
      return {
        ...all,
        as: "first",
        empty: null,
        ...(operation !== verb && { required: { model, operation } }),
      };
    case "exist":
      return { ...all, as: "field", field: "_count", empty: false };
    case "count":
      if (select === undefined)
        return { ...all, as: "field", field: "_count", empty: 0 };
      return { ...all, as: "first", empty: {} };
    default:
      return { ...all, as: "first", empty: {} };
  }
}

/** One operation as its caller asked it, its holes still in it. */
export interface Asked {
  readonly model: string;
  readonly verb: Operation;
  /** As the client spells it, `OrThrow` included. */
  readonly operation: string;
  readonly args: unknown;
  /** The scalars of its model, by field. */
  readonly scalars: Readonly<Record<string, Scalar>>;
}

/**
 * `adapter`, telling `plan` each table it names to be read: one read has an
 * alias, and one written has none.
 */
function recording(
  adapter: SqlQueries["adapter"],
  plan: PlanState
): SqlQueries["adapter"] {
  const { identifiers } = adapter;
  const table: typeof identifiers.table = (name, alias) => {
    if (alias !== undefined) plan.readTables.add(name);
    return identifiers.table(name, alias);
  };
  return Object.create(adapter, {
    identifiers: { value: { ...identifiers, table } },
  });
}

/** What a later step may go on from: a row that is there. */
const REQUIRED: ReadonlySet<string> = new Set([
  "findUniqueOrThrow",
  "findFirstOrThrow",
]);

/** The fields later steps name of each step's row. */
function fieldsRead(steps: readonly Asked[]): Set<string>[] {
  const read = steps.map(() => new Set<string>());
  for (const { args } of steps)
    rewrite(args, (member) => {
      if (member instanceof StepRef) read[member.step]!.add(member.field);
      return member;
    });
  return read;
}

/** What a call takes in place of a value left out, as JSON holds it. */
const asConstant = (value: unknown): PlanConst => {
  if (Array.isArray(value)) return value.map(asConstant);
  return typeof value === "bigint" || isUint8Array(value)
    ? tagged(value)
    : (value as PlanConst);
};

/**
 * `slot` with the default it was `declared` with, judged as a call's value is.
 * A document is held as its text: one of its keys may be the `$t` of a constant.
 */
function defaulted(
  slot: InputSlot,
  declared: unknown,
  dialect: WireDialect
): InputSlot {
  if (declared === undefined) return slot;
  let value: unknown;
  try {
    value = admitSlot(slot, declared, dialect);
  } catch (error) {
    return refuse(
      `The default of '${slot.name}' is none a call could pass: ${(error as Error).message}`
    );
  }
  return {
    ...slot,
    default:
      slot.kind === "json" && value !== null
        ? { $t: "json", v: JSON.stringify(value) }
        : asConstant(value),
  };
}

/** What a program is made of, before it is a plan. */
interface Lowered {
  readonly plan: PlanState;
  readonly reader: ProgramQueries;
  readonly script: Script;
  readonly answer: PlanAnswer;
}

/** A program that runs, and the plan it is where one is asked for. */
export interface Compiled<TInput, TResult, TBound> {
  readonly body: PlanBody<TInput, TResult, TBound>;
  /** The same plan each time, hashed the first. */
  compile(): CompiledPlan<TInput, TResult, TBound>;
}

export function compileProgram<TInput, TResult, TBound>(
  engine: QueryEngine,
  inputs: Declared,
  steps: readonly Asked[],
  /** The step that answers, where one does. */
  answering: number | undefined
): Compiled<TInput, TResult, TBound> {
  const { driver, route } = engine;
  const dialect = driver.dialect as WireDialect;
  const { queries } = route;
  if (!(DIALECTS.has(dialect) && queries instanceof SqlQueries))
    return refuse(`Programs do not run on ${dialect}.`);
  // The plan's own decoder reads what the shipped parser would, and no other.
  if (driver.result && !isStockSQLiteParser(driver.result))
    return refuse(
      "A program cannot run on a driver with a custom result parser."
    );
  const { schema, adapter } = queries;
  const target = targetOf(dialect, driver.driverName);
  const read = fieldsRead(steps);
  const tableIn = (name: string) => tableOf(schema.schema[name]!);

  /**
   * Every step as statements: a row read of a table `written` is held. Asked
   * `again`, it says nothing more to the static handlers.
   */
  function lower(written: ReadonlySet<string>, again = false): Lowered {
    const plan = new PlanState(inputs, dialect, target, adapter.noLimitValue);
    const reader = new ProgramQueries(schema, recording(adapter, plan), plan);
    const script = new Script(plan, reader, driver);
    const extend = extending(engine, plan, reader, steps, again);
    const used = new Set<number>();
    let answer: PlanAnswer = { as: "void" };
    for (const [index, asked] of steps.entries()) {
      const said = rewrite(asked.args, (member, path) => {
        if (member instanceof Hole) {
          const { input, name } = member;
          used.add(input);
          return new Token(input, name, inputs[input]![1], path);
        }
        if (member instanceof StepRef) return script.read(member, path);
        const step = stepOf(member);
        if (step !== undefined)
          refuse(
            `Step ${step} is no value at '${path}': pass one of its fields.`
          );
        return member;
      }) as Input;
      const model = schema.schema[asked.model]!;
      const extended = extend(asked, model, said);
      const gates = extended.scope?.domain.project?.projected(model)?.gates;
      for (const field of read[index]!)
        if (gates?.has(field))
          refuseStep(
            { index, asked },
            `cannot pass on '${field}': a rule gates reading it`
          );
      const answered = compileStep(script, {
        ...extended,
        index,
        asked,
        model,
        read: read[index]!,
        answers: index === answering,
        only: steps.length === 1,
        holds: written.has(tableOf(model)),
      });
      plan.requirePlaced(tokensIn(said));
      if (answered) answer = answered;
    }
    for (const [index, [name]] of inputs.entries())
      if (!used.has(index))
        refuse(
          `${index < plan.inputCount ? "Input" : "Server input"} '${name}' is declared but never used in the operation.`
        );
    return { plan, reader, script, answer };
  }

  const roots = new Set<string>();
  const reads: string[] = [];
  for (const { verb, model } of steps)
    if (isReadOperation(verb)) reads.push(tableIn(model));
    else roots.add(tableIn(model));
  let lowered = lower(roots);
  // What a write reaches beyond its own rows is known once it is written.
  const { writeTables: reached } = lowered.plan;
  if (reads.some((table) => reached.has(table) && !roots.has(table)))
    lowered = lower(new Set([...roots, ...reached]), true);

  const { plan, reader, script, answer } = lowered;
  const { statements, before } = script.finish();
  const slots = plan.slots.map((slot, index) =>
    defaulted(slot, inputs[index]?.[1].default, dialect)
  );
  const bound = slots.slice(plan.inputCount);
  const compiled: PlanBody<TInput, TResult, TBound> = {
    v: 1,
    dialect,
    target,
    // Low-cap SQLite transports (100 binds) deduplicate with `?N`; higher-cap
    // SQLite transports stay positional `?` so plans remain portable to `sqliteSend`.
    ...(dialect === "sqlite" &&
      Number(driver.maxBindParametersPerStatement) <= 100 && {
        numbered: true,
      }),
    profile: {
      ...reader.profile,
      // SQLite holds a document as text, which its driver's parser reads.
      ...(dialect === "sqlite" && { jsonAsText: true }),
      // MySQL answers `EXISTS` as a bigint, which its client leaves as text.
      ...(dialect === "mysql" && { stringBool: true }),
    },
    inputs: slots.slice(0, plan.inputCount),
    ...(bound.length > 0 && { bound }),
    ...(plan.scopes && { scopes: plan.scopes }),
    binds: plan.binds,
    choices: plan.choices,
    statements: statements.map((parts) => ({ parts })),
    ...(script.guards.length > 0 && {
      guards: script.guards.map((guard) => ({
        ...guard,
        statement: guard.statement + before,
      })),
    }),
    answer:
      answer.as === "void" ? answer : { ...answer, step: answer.step + before },
  };
  const body: PlanBody<TInput, TResult, TBound> = frozen(
    JSON.parse(JSON.stringify(compiled, shapeAsData))
  );
  const { extensionChain } = engine;
  const { readTables, writeTables, scopes } = plan;
  let whole: CompiledPlan<TInput, TResult, TBound> | undefined;
  return {
    body,
    compile() {
      if (whole) return whole;
      const touched = Object.keys(schema.schema)
        .filter((name) => {
          const table = tableIn(name);
          return readTables.has(table) || writeTables.has(table);
        })
        .sort();
      whole = frozen({
        ...body,
        id: hashOf(body),
        schemaHash: schemaHash(schema, touched),
        // What is declared under `server` is the program's, and no rule's.
        rulesHash: rulesHash(
          extensionChain,
          touched,
          scopes,
          slots.slice(inputs.length)
        ),
        tables: {
          read: [...readTables].sort(),
          write: [...writeTables].sort(),
        },
      });
      return whole;
    },
  };
}

/** Writes one step, and says what the call answers where it does. */
function compileStep(
  script: Script,
  step: Omit<Step, "args"> & Pick<Extended, "admit">
): PlanAnswer | undefined {
  const { schema } = script.reader;
  const { index, asked, model, said, answers, only, reader, admit } = step;
  const { verb, operation } = asked;
  if (!isReadOperation(verb))
    return writeStep(script, {
      ...step,
      args: admitWrite(
        index,
        schema,
        reader,
        script.plan,
        model,
        verb,
        said,
        admit
      ),
    });
  const args = admitOperation(admit, said);
  if (!(only && answers) && REQUIRED.has(operation))
    return readRow(script, { ...step, args });
  if (!answers)
    refuse(
      "An intermediate read step must be `findUniqueOrThrow` or `findFirstOrThrow`."
    );
  const { query } = reader.read(model, verb, args);
  const window = [args.take, args.skip].map(windowToken).find(Boolean);
  if (window && isRanked(args))
    window.refuse("cannot vary beside `orderBy._rank`");
  const at = script.add(query.sql);
  return answerOf(asked, verb, args, query.shape, reader, at);
}
