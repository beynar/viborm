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
import type { Scalar } from "@schema/scalars/base";
import { Hole, type InputDef } from "./input";
import { admitWrite } from "./payload";
import { ProgramQueries, windowToken } from "./queries";
import { Script } from "./script";
import { PlanState } from "./statement";
import { StepRef, stepOf } from "./step";
import { admitOperation, refuse, rewrite, Token, tokensIn } from "./token";
import type { CompiledPlan, PlanAnswer, ProgramTarget } from "./types";
import { readRow, type Step, writeStep } from "./write";

const DIALECTS: Readonly<Record<string, WireDialect>> = {
  postgresql: "postgresql",
  sqlite: "sqlite",
  mysql: "mysql",
};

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

export function compileProgram<TInput, TResult>(
  { driver, route }: QueryEngine,
  inputs: Readonly<Record<string, InputDef<unknown, boolean>>>,
  steps: readonly Asked[],
  /** The step that answers, where one does. */
  answering: number | undefined
): CompiledPlan<TInput, TResult> {
  const { dialect: driverDialect, driverName } = driver;
  const dialect = DIALECTS[driverDialect];
  const { queries } = route;
  if (dialect === undefined || !(queries instanceof SqlQueries))
    return refuse(`Programs do not run on ${driverDialect}.`);
  // The plan's own decoder reads what the shipped parser would, and no other.
  if (driver.result && !isStockSQLiteParser(driver.result))
    return refuse(
      "A program cannot run on a driver with a custom result parser."
    );
  const { schema, adapter } = queries;
  const target = targetOf(dialect, driverName);
  const plan = new PlanState(inputs, dialect, target, adapter.noLimitValue);
  const reader = new ProgramQueries(schema, adapter, plan);
  const script = new Script(plan, reader, driver);

  const names = Object.keys(inputs);
  const used = new Set<number>();
  const read = fieldsRead(steps);
  let answer: PlanAnswer = { as: "void" };
  for (const [index, asked] of steps.entries()) {
    const said = rewrite(asked.args, (member, path) => {
      if (member instanceof Hole) {
        const { input, name } = member;
        used.add(input);
        return new Token(input, names[input]!, inputs[name]!["~"], path);
      }
      if (member instanceof StepRef) return script.read(member, path);
      const step = stepOf(member);
      if (step !== undefined)
        refuse(
          `Step ${step} is no value at '${path}': pass one of its fields.`
        );
      return member;
    }) as Input;
    const answered = compileStep(script, {
      index,
      asked,
      model: schema.schema[asked.model]!,
      said,
      read: read[index]!,
      answers: index === answering,
      only: steps.length === 1,
    });
    plan.requirePlaced(tokensIn(said));
    if (answered) answer = answered;
  }
  for (const [index, name] of names.entries())
    if (!used.has(index))
      refuse(`Input '${name}' is declared but never used in the operation.`);

  const { statements, before } = script.finish();
  const compiled: CompiledPlan<TInput, TResult> = {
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
    inputs: plan.slots,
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
  return frozen(JSON.parse(JSON.stringify(compiled, shapeAsData)));
}

/** Writes one step, and says what the call answers where it does. */
function compileStep(
  script: Script,
  step: Omit<Step, "args">
): PlanAnswer | undefined {
  const { reader, plan } = script;
  const { schema } = reader;
  const { index, asked, model, said, answers, only } = step;
  const { verb, operation } = asked;
  if (!isReadOperation(verb))
    return writeStep(script, {
      ...step,
      args: admitWrite(index, schema, reader, plan, model, verb, said),
    });
  const args = admitOperation((raw) => schema.admit(model, verb, raw), said);
  if (!only && REQUIRED.has(operation))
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
