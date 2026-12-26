/**
 * Compiles one operation, described over holes, to a plan.
 *
 * The operation is admitted and lowered by the library itself: its schemas
 * admit it with a {@link Token} where a value will stand, and
 * {@link ProgramQueries} is its read compiler.
 */
import type { WireDialect } from "@adapters/shared/wire-encode";
import { isStockSQLiteParser } from "@drivers/shared/sqlite-utils";
import type { QueryEngine } from "@query-engine/query-engine";
import { type Shape, shapeAsData } from "@query-engine/raptor3/shared/decoder";
import { relations } from "@query-engine/raptor3/shared/query";
import {
  type Arguments,
  entries,
  isReadOperation,
  type Operation,
  type ReadOperation,
} from "@query-engine/raptor3/shared/schema";
import { SqlQueries } from "@query-engine/raptor3/shared/sql-queries";
import { Sql } from "@sql";
import { Hole, type InputDef } from "./input";
import { ProgramQueries, windowToken } from "./queries";
import { Branch, PlanState, widest } from "./statement";
import { admitOperation, refuse, rewrite, Token, tokensIn } from "./token";
import type { CompiledPlan, PlanAnswer, ProgramTarget } from "./types";

/** What Cloudflare D1 takes of one statement. */
const D1_STATEMENT_BYTES = 100_000;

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

/** The most relations a statement may reference, over what its choices answer. */
function relationsIn(statement: Sql): number {
  let count = relations(statement);
  for (const value of Sql.peek(statement).values)
    if (value instanceof Branch)
      count += Math.max(...Object.values(value.arms).map(relationsIn));
  return count;
}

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
  reader: ProgramQueries
): PlanAnswer {
  const all = { step: 0, shape };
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
}

export function compileProgram<TInput, TResult>(
  { driver, route }: QueryEngine,
  inputs: Readonly<Record<string, InputDef<unknown, boolean>>>,
  asked: Asked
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
  const { verb } = asked;
  if (!isReadOperation(verb))
    return refuse(
      `A program cannot ${asked.operation} yet: it compiles reads alone.`
    );
  const { schema, adapter } = queries;
  const target = targetOf(dialect, driverName);
  const plan = new PlanState(inputs, dialect, target, adapter.noLimitValue);

  const model = schema.schema[asked.model]!;
  const names = Object.keys(inputs);
  const planted = rewrite(asked.args, (member, path) =>
    member instanceof Hole
      ? new Token(
          member.input,
          names[member.input]!,
          inputs[member.name]!["~"],
          path
        )
      : member
  );
  const args = admitOperation((raw) => schema.admit(model, verb, raw), planted);
  const reader = new ProgramQueries(schema, adapter, plan);
  const { query } = reader.read(model, verb, args);
  const tokens = tokensIn(planted);
  const window = [args.take, args.skip].map(windowToken).find(Boolean);
  if (window && isRanked(args))
    window.refuse("cannot vary beside `orderBy._rank`");
  const parts = plan.fragments(query.sql);
  plan.requirePlaced(tokens);
  for (const [index, name] of names.entries())
    if (!tokens.some((token) => token.input === index))
      refuse(`Input '${name}' is declared but never used in the operation.`);
  if (driverName === "d1" && widest(parts) > D1_STATEMENT_BYTES)
    refuse(
      `The statement may exceed the ${D1_STATEMENT_BYTES} bytes D1 takes: declare fewer variable inputs.`
    );
  const bound = adapter.capabilities.relationsPerStatement;
  if (bound !== undefined && relationsIn(query.sql) > bound)
    refuse(`The statement references more than ${bound} relations.`);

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
    statements: [{ parts }],
    answer: answerOf(asked, verb, args, query.shape, reader),
  };
  return frozen(JSON.parse(JSON.stringify(compiled, shapeAsData)));
}
