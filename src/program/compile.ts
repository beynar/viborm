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
import type { Shape } from "@query-engine/raptor3/shared/decoder";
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
import { planScopes, planShape, planSlot } from "./compact";
import { type Extended, extending } from "./extension";
import { hashOf, rulesHash, schemaHash } from "./fingerprint";
import { Hole, RowFieldHole } from "./input";
import { admitWrite } from "./payload";
import { ProgramQueries, windowToken } from "./queries";
import { admitSlot } from "./run";
import { Script } from "./script";
import { type Declared, PlanState, tagged } from "./statement";
import { branchOf, refuseStep, StepRef, seriesOf, stepOf } from "./step";
import {
  admitOperation,
  CompiledRowSeries,
  RowFieldToken,
  refuse,
  rewrite,
  Token,
  tokensIn,
} from "./token";
import type {
  CompiledPlan,
  PlanAnswer,
  PlanBind,
  PlanBody,
  PlanConst,
  PlanGuardCond,
  PlanLeafAnswer,
  PlanShape,
  ProgramTarget,
  Slot,
} from "./types";
import { readRow, type Step, type StepResult, writeStep } from "./write";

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
): PlanLeafAnswer {
  const all = { step, shape: planShape(shape) };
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

/** Symbolic branch guard held across lowering passes before interning into `PlanState.choices`. */
export type SymbolicCond =
  | {
      readonly kind: "exists";
      readonly slot: number;
      readonly expect: "t" | "f";
    }
  | { readonly kind: "bool"; readonly slot: number; readonly expect: "t" | "f" }
  | { readonly kind: "eq"; readonly slot: number; readonly expect: string };

/** One operation as its caller asked it, its holes still in it. */
export interface Asked {
  readonly model: string;
  readonly verb: Operation;
  /** As the client spells it, `OrThrow` included. */
  readonly operation: string;
  readonly args: unknown;
  /** The scalars of its model, by field. */
  readonly scalars: Readonly<Record<string, Scalar>>;
  /** Symbolic branch conditions under which this step executes. */
  readonly conds?: readonly SymbolicCond[];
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
  const scan = (member: unknown): unknown => {
    if (member instanceof StepRef) read[member.step]!.add(member.field);
    else {
      const series = seriesOf(member);
      if (series) rewrite(series.template, scan);
    }
    return member;
  };
  for (const { args } of steps) rewrite(args, scan);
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
function defaulted(slot: Slot, declared: unknown, dialect: WireDialect): Slot {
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
      slot.type === "json" && value !== null
        ? { $t: "json", v: JSON.stringify(value) }
        : slot.type === "point" && value !== null
          ? {
              $t: "point",
              v: [
                (value as { readonly longitude: number }).longitude,
                (value as { readonly latitude: number }).latitude,
              ],
            }
          : asConstant(value),
  };
}

/** `list` where it holds something: a plan leaves an empty one out. */
const filled = <T>(list: readonly T[]): readonly T[] | undefined =>
  list.length > 0 ? list : undefined;

/** First explicitly selected read-gated field in `shape`, which would reject post-commit. */
function refusedGatePath(shape: PlanShape): string | undefined {
  if (typeof shape === "string" || "type" in shape) return undefined;
  if ("fields" in shape) {
    if (shape.gated)
      for (const entry of Object.values(shape.gated))
        if (entry.refused !== undefined) return entry.refused;
    for (const member of Object.values(shape.fields)) {
      const found = refusedGatePath(member);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if ("arms" in shape) {
    for (const arm of Object.values(shape.arms)) {
      const found = refusedGatePath(arm);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  return refusedGatePath(shape.row);
}

/** Normalized answer shape produced by `define` before lowering to `PlanAnswer`. */
export type AnswerLayout =
  | { readonly kind: "void" }
  | { readonly kind: "step"; readonly step: number }
  | {
      readonly kind: "record";
      readonly entries: readonly (readonly [
        key: string,
        layout: AnswerLayout,
      ])[];
    }
  | { readonly kind: "tuple"; readonly items: readonly AnswerLayout[] }
  | {
      readonly kind: "cases";
      readonly exhaustive: boolean;
      readonly arms: readonly (readonly [
        conds: readonly SymbolicCond[],
        layout: AnswerLayout,
      ])[];
    };

function answeringStepsOf(
  layout: AnswerLayout,
  out = new Set<number>()
): Set<number> {
  if (layout.kind === "step") out.add(layout.step);
  else if (layout.kind === "record")
    for (const [, child] of layout.entries) answeringStepsOf(child, out);
  else if (layout.kind === "tuple")
    for (const child of layout.items) answeringStepsOf(child, out);
  else if (layout.kind === "cases")
    for (const [, child] of layout.arms) answeringStepsOf(child, out);
  return out;
}

const sameCond = (a: SymbolicCond, b: SymbolicCond): boolean =>
  a.kind === b.kind && a.slot === b.slot && a.expect === b.expect;

const condsImpliedBy = (
  needed: readonly SymbolicCond[],
  held: readonly SymbolicCond[]
): boolean => needed.every((cond) => held.some((each) => sameCond(each, cond)));

/** Whether `targetStep` is guaranteed decoded on every path where `activeConds` holds. */
function alwaysDecoded(
  layout: AnswerLayout,
  targetStep: number,
  activeConds: readonly SymbolicCond[]
): boolean {
  if (layout.kind === "void") return false;
  if (layout.kind === "step") return layout.step === targetStep;
  if (layout.kind === "record")
    return layout.entries.some(([, child]) =>
      alwaysDecoded(child, targetStep, activeConds)
    );
  if (layout.kind === "tuple")
    return layout.items.some((child) =>
      alwaysDecoded(child, targetStep, activeConds)
    );
  for (const [armConds, child] of layout.arms)
    if (condsImpliedBy(armConds, activeConds))
      return alwaysDecoded(child, targetStep, activeConds);
  return (
    layout.exhaustive &&
    layout.arms.every(([armConds, child]) =>
      alwaysDecoded(child, targetStep, [...activeConds, ...armConds])
    )
  );
}

function internConds(
  plan: PlanState,
  conds: readonly SymbolicCond[] | undefined,
  used: Set<number>
): PlanGuardCond[] {
  if (!conds?.length) return [];
  return conds.map((cond): PlanGuardCond => {
    used.add(cond.slot);
    if (cond.kind === "exists")
      return [plan.choice(["c", cond.slot, { exists: true }]), cond.expect];
    if (cond.kind === "bool")
      return [plan.choice(["c", cond.slot, { equals: true }]), cond.expect];
    return [plan.choice(["o", cond.slot]), cond.expect];
  });
}

function collectLayoutConds(
  layout: AnswerLayout,
  plan: PlanState,
  used: Set<number>
): void {
  if (layout.kind === "record")
    for (const [, child] of layout.entries)
      collectLayoutConds(child, plan, used);
  else if (layout.kind === "tuple")
    for (const child of layout.items) collectLayoutConds(child, plan, used);
  else if (layout.kind === "cases")
    for (const [armConds, child] of layout.arms) {
      internConds(plan, armConds, used);
      collectLayoutConds(child, plan, used);
    }
}

/** What a program is made of, before it is a plan. */
interface Lowered {
  readonly plan: PlanState;
  readonly script: Script;
  readonly answers: ReadonlyMap<number, PlanLeafAnswer>;
  readonly deferredRefusal: boolean;
}

/** A program that runs, and the plan it is where one is asked for. */
export interface Compiled<TInput, TResult, TBound> {
  readonly body: PlanBody<TInput, TResult, TBound>;
  /** Final post-setup statement index to its source step metadata, for error attribution. */
  readonly stepAt: ReadonlyMap<number, Asked>;
  /** The same plan each time, hashed the first. */
  compile(): CompiledPlan<TInput, TResult, TBound>;
}

export function compileProgram<TInput, TResult, TBound>(
  engine: QueryEngine,
  inputs: Declared,
  steps: readonly Asked[],
  layout: AnswerLayout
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

  const answeringSteps = answeringStepsOf(layout);
  const roots = new Set<string>();
  const reads: string[] = [];
  for (const { verb, model } of steps)
    if (isReadOperation(verb)) reads.push(tableIn(model));
    else roots.add(tableIn(model));
  const hasWrites = roots.size > 0;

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
    const usedRowFields = new Set<string>();
    const answers = new Map<number, PlanLeafAnswer>();
    let deferredRefusal = false;
    for (const [index, asked] of steps.entries()) {
      const stepConds = internConds(plan, asked.conds, used);
      const replaceMember = (
        member: unknown,
        path: string,
        inRowTemplate: boolean
      ): unknown => {
        if (member instanceof RowFieldHole) {
          usedRowFields.add(`${member.input}.${member.field}`);
          const fieldFacts = inputs[member.input]![1].fields![member.field]![1];
          return new RowFieldToken(
            member.input,
            member.field,
            member.name,
            fieldFacts,
            path
          );
        }
        if (member instanceof Hole) {
          const { input, name, narrowed } = member;
          const base = inputs[input]![1];
          if (base.type === "rows")
            refuse(
              `Input '${name}' at '${path}' is a 'rows' input: pass it to \`each()\` or \`when()\`.`
            );
          used.add(input);
          const facts = narrowed
            ? { ...base, optional: undefined, nullable: undefined }
            : base;
          return new Token(input, name, facts, path);
        }
        if (member instanceof StepRef) return script.read(member, path);
        const series = seriesOf(member);
        if (series) {
          if (inRowTemplate || asked.verb !== "createMany" || path !== "data")
            refuse(
              `\`each()\` at '${path}' can only be used as the root \`data\` of \`createMany\`.`
            );
          used.add(series.slot);
          const template = rewrite(
            series.template,
            (inner, innerPath) => replaceMember(inner, innerPath, true),
            "data.0"
          ) as Record<string, unknown>;
          return new CompiledRowSeries(series.slot, series.name, template);
        }
        const step = stepOf(member);
        if (step !== undefined)
          refuse(
            `Step ${step} is no value at '${path}': pass one of its fields.`
          );
        if (branchOf(member))
          refuse(
            `A branch result is no value at '${path}': return it from the program, or place it in a composite answer.`
          );
        return member;
      };
      const said = rewrite(asked.args, (member, path) =>
        replaceMember(member, path, false)
      ) as Input;
      const model = schema.schema[asked.model]!;
      const extended = extend(asked, model, said);
      const gates = extended.scope?.domain.project?.projected(model)?.gates;
      for (const field of read[index]!)
        if (gates?.has(field))
          refuseStep(
            { index, asked },
            `cannot pass on '${field}': a rule gates reading it`
          );
      const stepOut = script.under(stepConds, () =>
        compileStep(script, {
          ...extended,
          index,
          asked,
          model,
          read: read[index]!,
          answers: answeringSteps.has(index),
          guaranteedDecoded: alwaysDecoded(layout, index, asked.conds ?? []),
          only: steps.length === 1 && stepConds.length === 0,
          holds: written.has(tableOf(model)),
          hasWrites,
          lastStep: index === steps.length - 1,
        })
      );
      plan.requirePlaced(tokensIn(said));
      if (stepOut) {
        const { answer: answered } = stepOut;
        if (stepOut.deferredRefusal) deferredRefusal = true;
        if ("shape" in answered) {
          const refused = refusedGatePath(answered.shape);
          if (refused !== undefined) {
            if (hasWrites)
              refuseStep(
                { index, asked },
                `cannot explicitly select read-gated field '${refused}' in a program that writes: a post-commit FORBIDDEN cannot roll back committed writes`
              );
            deferredRefusal = true;
          }
        }
        answers.set(index, answered);
      }
    }
    collectLayoutConds(layout, plan, used);
    for (const [index, [name, facts]] of inputs.entries()) {
      const prefix = index < plan.inputCount ? "Input" : "Server input";
      if (!used.has(index))
        refuse(
          `${prefix} '${name}' is declared but never used in the operation.`
        );
      if (facts.fields)
        for (const [fieldIndex, [fieldName]] of facts.fields.entries())
          if (!usedRowFields.has(`${index}.${fieldIndex}`))
            refuse(
              `${prefix} '${name}.${fieldName}' is declared but never used in the operation.`
            );
    }
    return { plan, script, answers, deferredRefusal };
  }

  let lowered = lower(roots);
  // What a write reaches beyond its own rows is known once it is written.
  const { writeTables: reached } = lowered.plan;
  if (reads.some((table) => reached.has(table) && !roots.has(table)))
    lowered = lower(new Set([...roots, ...reached]), true);

  const { plan, script, answers, deferredRefusal } = lowered;
  const { statements, before, restore } = script.finish();
  const stepAt = new Map<number, Asked>();
  const dummyUsed = new Set<number>();
  const materialize = (node: AnswerLayout): PlanAnswer => {
    if (node.kind === "void") return { as: "void" };
    if (node.kind === "step") {
      const leaf = answers.get(node.step)!;
      const finalStep = leaf.step! + before;
      stepAt.set(finalStep, steps[node.step]!);
      return { ...leaf, step: finalStep || undefined };
    }
    if (node.kind === "record")
      return {
        as: "record",
        entries: node.entries.map(([key, child]) => [key, materialize(child)]),
      };
    if (node.kind === "tuple")
      return {
        as: "tuple",
        items: node.items.map(materialize),
      };
    return {
      as: "cases",
      arms: node.arms.map(([armConds, child]) => [
        internConds(plan, armConds, dummyUsed),
        materialize(child),
      ]),
    };
  };
  const answer = materialize(layout);
  const slots = plan.slots.map((slot, index) => {
    const declared = inputs[index]?.[1];
    if (slot.fields && declared?.fields)
      return {
        ...slot,
        fields: slot.fields.map((field, fieldIndex) =>
          defaulted(field, declared.fields![fieldIndex]![1].default, dialect)
        ),
      };
    return defaulted(slot, declared?.default, dialect);
  });
  const hasV3Slot = (slot: Slot): boolean =>
    slot.type === "point" ||
    slot.type === "vector" ||
    (slot.type === "number" && slot.nonNegative === true) ||
    (slot.fields?.some(hasV3Slot) ?? false);
  const hasV3Bind = (bind: PlanBind): boolean =>
    typeof bind === "object" &&
    "spec" in bind &&
    (bind.spec?.jsonArrayWrap === true ||
      bind.spec?.type === "point" ||
      bind.spec?.type === "vector");
  const usesV3 =
    hasWrites ||
    deferredRefusal ||
    script.guards.length > 0 ||
    restore.length > 0 ||
    slots.some(hasV3Slot) ||
    plan.binds.some(hasV3Bind) ||
    plan.choices.some((choice) => choice[0] === "m");
  const usesV2 =
    answer.as === "record" ||
    answer.as === "tuple" ||
    answer.as === "cases" ||
    statements.some((st) => !Array.isArray(st)) ||
    slots.some((slot) => slot.type === "rows");
  const compiled: PlanBody<TInput, TResult, TBound> = {
    v: usesV3 ? 3 : usesV2 ? 2 : 1,
    target,
    // Low-cap SQLite transports (100 binds) deduplicate with `?N`, which D1 says
    // by itself; higher-cap ones stay positional `?` so plans remain portable to
    // `sqliteSend`.
    ...(target === "sqlite" &&
      Number(driver.maxBindParametersPerStatement) <= 100 && {
        numbered: true,
      }),
    inputs: filled(
      slots.slice(0, plan.inputCount).map((slot) => planSlot(slot))
    ),
    bound: filled(
      slots
        .slice(plan.inputCount)
        .map((slot) => planSlot(slot, slot.path ?? [slot.name]))
    ),
    scopes: plan.scopes && planScopes(plan.scopes, plan),
    binds: filled(plan.binds),
    choices: filled(plan.choices),
    statements,
    guards: filled(
      script.guards.map((guard) => ({
        ...guard,
        statement: guard.statement + before,
      }))
    ),
    restore: filled(restore),
    ...(hasWrites && { writes: true as const }),
    ...(deferredRefusal && { deferredRefusal: true as const }),
    answer,
  };
  const body: PlanBody<TInput, TResult, TBound> = frozen(
    JSON.parse(JSON.stringify(compiled))
  );
  const { extensionChain } = engine;
  const { readTables, writeTables, scopes } = plan;
  let whole: CompiledPlan<TInput, TResult, TBound> | undefined;
  return {
    body,
    stepAt,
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
  step: Omit<Step, "args"> &
    Pick<Extended, "admit"> & {
      readonly guaranteedDecoded: boolean;
      readonly hasWrites: boolean;
      readonly lastStep: boolean;
    }
): StepResult | undefined {
  const { schema } = script.reader;
  const {
    index,
    asked,
    model,
    said,
    answers,
    guaranteedDecoded,
    read,
    hasWrites,
    lastStep,
    reader,
    admit,
  } = step;
  const { verb, operation } = asked;
  if (!isReadOperation(verb)) {
    const admitted = admitWrite(
      index,
      schema,
      reader,
      script.plan,
      model,
      verb,
      said,
      admit
    );
    return writeStep(script, {
      ...step,
      args: admitted.args,
      series: admitted.series,
    });
  }
  const args = admitOperation(admit, said);
  const window = [args.take, args.skip].map(windowToken).find(Boolean);
  if (window && isRanked(args))
    window.refuse("cannot vary beside `orderBy._rank`");
  const decoderOnly = guaranteedDecoded && !hasWrites && read.size === 0;
  if (!decoderOnly && REQUIRED.has(operation))
    return readRow(script, { ...step, args });
  if (!answers)
    refuse(
      "An intermediate read step must be `findUniqueOrThrow` or `findFirstOrThrow`."
    );
  const { query } = reader.read(model, verb, args);
  const at = script.addRead(query, !lastStep);
  return {
    answer: answerOf(asked, verb, args, query.shape, reader, at),
    ...(operation !== verb && { deferredRefusal: true }),
  };
}
