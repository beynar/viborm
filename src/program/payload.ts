/**
 * What a write says of its rows. The schemas of a payload take values alone,
 * so it is admitted with a sample where a token stands, and the token is put
 * back; what the schemas generated where the payload said nothing is the
 * moment's own, and each call of the program generates it again.
 */
import type {
  Arguments,
  EngineSchema,
  Input,
  Operation,
} from "@query-engine/raptor3/shared/schema";
import { isArr, isPlain, scalarsOf } from "@query-engine/raptor3/shared/terms";
import type { AnyModel } from "@schema/model";
import { isGeneratorDefault } from "@schema/scalars/common";
import type { ProgramQueries } from "./queries";
import { type Column, samplesOf } from "./samples";
import type { PlanState } from "./statement";
import {
  type Admit,
  admitOperation,
  CompiledRowSeries,
  GenToken,
  mapValues,
  refuse,
  Token,
} from "./token";
import type { GenKind } from "./types";

/** One row's worth of a payload: what was said of it, and the copy written to. */
interface RowData {
  readonly model: AnyModel;
  readonly said: Input;
  readonly data: Input;
  readonly path: string;
  readonly updates: boolean;
}

/** The members of an update that hold one value of the column. */
const HOLDS_A_VALUE = [
  "set",
  "increment",
  "decrement",
  "multiply",
  "divide",
  "push",
  "unshift",
];

const listOf = (value: unknown): unknown[] => {
  if (value === undefined) return [];
  return isArr(value) ? value : [value];
};

/** An update of a relation is its data, or `{ where, data }`. */
const updateIn = (entry: Input): Input =>
  isPlain(entry.data) ? (entry.data as Input) : entry;

/**
 * The rows each verb of a relation writes: the member that holds each, the
 * entry itself where none is named, and whether they are there already.
 */
const NESTED: Readonly<
  Record<string, readonly (readonly [member: string, updates: boolean])[]>
> = {
  create: [["", false]],
  createMany: [["data", false]],
  update: [["", true]],
  updateMany: [["data", true]],
  upsert: [
    ["create", false],
    ["update", true],
  ],
  connectOrCreate: [["create", false]],
};

/** The members of one value or a list, each beside its own in `other` and its path. */
function* paired(
  value: unknown,
  other: unknown,
  path: string
): Generator<[value: unknown, other: unknown, path: string]> {
  const others = listOf(other);
  for (const [index, member] of listOf(value).entries())
    yield [member, others[index], isArr(value) ? `${path}.${index}` : path];
}

/** Every row `said` states, beside the same row of `data`, relations included. */
function* rowsOf(
  schema: EngineSchema,
  model: AnyModel,
  said: unknown,
  data: unknown,
  path: string,
  updates: boolean
): Generator<RowData> {
  if (!(isPlain(said) && isPlain(data))) return;
  yield { model, said, data, path, updates };
  for (const name of model["~"].relationNames) {
    const [mine, theirs] = [said[name], data[name]];
    if (!(isPlain(mine) && isPlain(theirs))) continue;
    const { edge, member } = schema.index.get(model)!.get(name)!;
    if ("members" in edge && !member)
      refuse(
        `A program cannot write through the polymorphic relation at '${path}.${name}': write its rows by steps of their own.`
      );
    const { target } = schema.membership(model, name);
    for (const [verb, members] of Object.entries(NESTED))
      for (const [entry, other, at] of paired(
        mine[verb],
        theirs[verb],
        `${path}.${name}.${verb}`
      ))
        for (const [held, changes] of members) {
          const read = (from: unknown): unknown => {
            if (!isPlain(from)) return undefined;
            if (held) return from[held];
            return changes ? updateIn(from) : from;
          };
          const place = held ? `${at}.${held}` : at;
          for (const [row, each, where] of paired(
            read(entry),
            read(other),
            place
          ))
            yield* rowsOf(schema, target, row, each, where, changes);
        }
  }
}

/** The rows an operation's arguments write. */
function* writtenRows(
  schema: EngineSchema,
  model: AnyModel,
  verb: Operation,
  said: Input,
  args: Input
): Generator<RowData> {
  const creates = verb === "create" || verb === "createMany";
  for (const [name, updates] of [
    ["data", !creates],
    ["create", false],
    ["update", true],
  ] as const)
    for (const [row, each, path] of paired(said[name], args[name], name))
      yield* rowsOf(schema, model, row, each, path, updates);
}

/** `field` of `data`, or the `member` of its update that holds the value. */
export function put(
  data: Input,
  field: string,
  value: unknown,
  member = "set"
): void {
  const held = data[field];
  const updates = isPlain(held) && Object.hasOwn(held, member);
  data[field] = updates ? { ...held, [member]: value } : value;
}

/** A copy of `value` a sample can be put in: what holds no other is shared. */
const copied = (value: unknown): unknown => {
  if (isArr(value)) return value.map(copied);
  return isPlain(value) ? mapValues(value, copied) : value;
};

/** A token, the place it was written at, and the member of an update it is. */
type Planted = [token: Token, model: AnyModel, field: string, member?: string];

function* tokensOf({ model, said, updates }: RowData): Generator<Planted> {
  for (const field of model["~"].scalarFieldNames) {
    const value = said[field];
    if (value instanceof Token) yield [value, model, field];
    else if (updates && isPlain(value))
      for (const member of HOLDS_A_VALUE) {
        const held = value[member];
        if (held instanceof Token) yield [held, model, field, member];
      }
  }
}

/** Refuses what no sample would tell of `token` where a row is written with it. */
export function requireWritable(
  plan: PlanState,
  [token, model, field, member]: Planted,
  updates: boolean
): void {
  const { state } = scalarsOf(model)[field]!["~"];
  const { optional, nullable, list } = token.facts;
  if (state.schema !== undefined)
    token.refuse("cannot target a field with a custom `.schema()`");
  if (optional) token.refuse("cannot be optional in write data");
  if (nullable && !(state.nullable && (member ?? "set") === "set"))
    token.refuse("may be null, which its field does not take there");
  if (Boolean(list) !== Boolean(state.array))
    token.refuse(
      state.array
        ? "must be declared a list (`[]`)"
        : "is a list, and its field holds one value"
    );
  // Zero has no quotient, and it is what MySQL generates a key for.
  if (
    token.input >= 0 &&
    (member === "divide" ||
      (!updates && state.autoGenerate?.kind === "increment"))
  )
    plan.state(token, "nonZero", true);
}

/** What a step writes where its payload says nothing of `field`, which the schema answered `value` for. */
export function generated(
  step: number,
  reader: Identifies,
  model: AnyModel,
  field: string,
  path: string,
  value: unknown,
  perRow = false
): unknown {
  const scalar = scalarsOf(model)[field]!;
  const { autoGenerate, type, default: standing } = scalar["~"].state;
  if (typeof standing === "function" && !isGeneratorDefault(standing))
    return refuse(
      `Field '${field}' uses a custom function default, which cannot be compiled into a program; pass it as an input.`
    );
  if (!autoGenerate || typeof standing !== "function") return value;
  const { kind, prefix, length } = autoGenerate;
  if (kind === "cuid")
    return refuse(
      `Field '${field}' uses auto-generated CUID2, which is not supported in compiled programs; pass the id as an input or use uuid/uuidv7/ulid/ksuid/nanoid.`
    );
  return new GenToken(
    `Step ${step}'s generated '${path}'`,
    reader.columnOf(scalar, reader.identifier(model, field)),
    path,
    {
      g: CLOCK_KINDS.has(kind) ? clockOf(type) : (kind as GenKind),
      ...(prefix !== undefined && { prefix }),
      ...(length !== undefined && { length }),
    },
    undefined,
    perRow
  );
}

/** A value `field` takes where `token` will stand. */
export function sampleOf(
  reader: Identifies,
  model: AnyModel,
  field: string,
  { facts: { list } }: Token
): unknown {
  const { spec, enumValues } = reader.columnOf(
    reader.physical(model, field).scalar,
    reader.identifier(model, field)
  );
  const samples = enumValues ?? samplesOf(spec);
  return list ? samples : samples[0];
}

type Identifies = Pick<ProgramQueries, "physical" | "identifier" | "columnOf">;

const CLOCK_KINDS: ReadonlySet<string> = new Set(["now", "updatedAt"]);

/** What a column of `type` holds of an instant. */
const clockOf = (type: string): GenKind =>
  type === "date" || type === "time" ? type : "now";

/** The call's own instant, as `column` holds it. */
export const callInstant = (column: Column, path: string): GenToken =>
  new GenToken("The call's instant", column, path, {
    g: clockOf(column.spec.type),
  });

/** `said`, a write's arguments, admitted with its tokens in place. */
export function admitWrite(
  step: number,
  schema: EngineSchema,
  reader: Identifies,
  plan: PlanState,
  model: AnyModel,
  verb: Operation,
  said: Input,
  admit: Admit
): { readonly args: Arguments; readonly series?: CompiledRowSeries } {
  const series =
    verb === "createMany" && said.data instanceof CompiledRowSeries
      ? said.data
      : undefined;
  if (series) {
    for (const rel of model["~"].relationNames)
      if (series.template[rel] !== undefined)
        refuse(
          `\`each()\` on '${model["~"].names.ts!}.createMany' cannot write nested relation '${rel}'.`
        );
  }
  const source: Input = series ? { ...said, data: [series.template] } : said;
  const shadow = copied(source) as Input;
  const sampled: Token[] = [];
  for (const row of writtenRows(schema, model, verb, source, shadow))
    for (const planted of tokensOf(row)) {
      const [token, owner, field, member] = planted;
      requireWritable(plan, planted, row.updates);
      put(row.data, field, sampleOf(reader, owner, field, token), member);
      sampled.push(token);
    }
  const args = admitOperation(admit, shadow, sampled);
  for (const row of writtenRows(schema, model, verb, source, args)) {
    const { data, path } = row;
    for (const [token, , field, member] of tokensOf(row))
      put(data, field, token, member);
    for (const field of row.model["~"].scalarFieldNames)
      if (row.said[field] === undefined && data[field] !== undefined)
        put(
          data,
          field,
          generated(
            step,
            reader,
            row.model,
            field,
            `${path}.${field}`,
            data[field],
            series !== undefined
          )
        );
  }
  if (series) {
    const [admittedRow] = listOf(args.data) as Input[];
    return {
      args,
      series: series.withRow(admittedRow!),
    };
  }
  return { args };
}
