// `guards(config)`: refuse a call that could read or write a whole table.
//
// A first moment (`call`) on every model operation: it reads the arguments,
// before validation, and refuses the call by throwing. It never changes one:
// a clamped `take` would answer a page the caller believes complete.

import { QueryError } from "../errors";
import { call } from "../extensions/call";
import { extensionError } from "../extensions/chain";
import { extension } from "../extensions/extension";
import { models, target } from "../extensions/on";
// Types only from the root: a value imported from it would make this entry
// reach every module the root reaches.
import type {
  AnyModel,
  AnyRelation,
  AnyTarget,
  EmptyFacts,
  Extension,
} from "../index";
import { readToOneUpdateForm } from "../validation/relations/to-one-update-form";
import { isRecord } from "../validation/value-guards";
import { isEmptyWhere } from "./where";

const NAME = "viborm.guards";

/** What `guards(...)` refuses. At least one guard is on. */
export interface GuardsConfig {
  /** Refuse a list read with no `take`: `findMany`, and every to-many relation read. */
  readonly requireTake?: boolean;
  /** Refuse a list read whose `take` is over this many rows, in either direction. */
  readonly maxTake?: number;
  /** Refuse an `updateMany` or `deleteMany` whose `where` states no condition, nested ones included. */
  readonly requireWhere?: boolean;
}

type Guard = keyof GuardsConfig;
type Args = Readonly<Record<string, unknown>>;

/** One call being read. */
interface Walk {
  readonly config: GuardsConfig;
  readonly schema: Readonly<Record<string, AnyModel>>;
  readonly refuse: (guard: Guard, path: string, problem: string) => never;
  /**
   * The argument objects being read, each inside the one before it: one met
   * again inside itself is not read twice, so arguments that contain
   * themselves end. An object used in two places is read in both.
   */
  readonly within: Set<unknown>;
}

/**
 * Refuse unbounded list reads and bulk writes without a condition:
 * `client.$extends(guards({ requireTake: true, maxTake: 500, requireWhere:
 * true }))`. Applied last, it reads the arguments as every other extension
 * left them.
 */
export function guards(config: GuardsConfig): Extension<AnyTarget, EmptyFacts> {
  admit(config);
  // Its own copy: the caller's object may change after.
  const own = { ...config };
  const boundsLists = own.requireTake === true || own.maxTake !== undefined;
  return extension(
    NAME,
    call((c) => {
      const { model, operation, schema } = c;
      // Arguments that are no object are validation's to refuse.
      const args = isRecord(c.args) ? c.args : {};
      const walk: Walk = {
        config: own,
        schema,
        within: new Set(),
        refuse: (guard, path, problem) => {
          throw new QueryError(
            `guards: ${model}.${operation} refused by ${guard}: ${path} ${problem}.`,
            {
              // The members an error's `meta` keeps (`errors/diagnostics.ts`):
              // the guard is its `reason`, the argument its `field`.
              meta: {
                method: "guards",
                model,
                operation,
                reason: guard,
                field: path,
              },
            }
          );
        },
      };
      const root = schema[model]!;
      if (own.requireWhere) {
        if (operation === "updateMany" || operation === "deleteMany")
          conditioned(walk, args.where, "where", "row");
        writes(walk, root, args, "");
      }
      if (boundsLists) {
        if (operation === "findMany") bounded(walk, args.take, "take");
        selections(walk, root, args, "");
      }
    }, target(models))
  );
}

const GUARDS: readonly string[] = ["requireTake", "maxTake", "requireWhere"];

/** Refuse a configuration that is not one, when the extension is made. */
function admit(config: GuardsConfig): void {
  const given: unknown = config;
  if (!isRecord(given)) extensionError("guards: takes an object.", NAME);
  for (const [guard, value] of Object.entries(given)) {
    if (!GUARDS.includes(guard))
      extensionError(
        `guards: unknown guard "${guard}"; the guards are ${GUARDS.join(", ")}.`,
        NAME
      );
    if (value === undefined) continue;
    if (guard === "maxTake") {
      if (!(Number.isSafeInteger(value) && Number(value) > 0))
        extensionError("guards: maxTake must be a positive integer.", NAME);
    } else if (typeof value !== "boolean")
      extensionError(`guards: ${guard} must be a boolean.`, NAME);
  }
  if (Object.values(given).every((value) => !value))
    extensionError(`guards: turn on one of ${GUARDS.join(", ")}.`, NAME);
}

/** Refuse the bound of one list read when it is missing or too large. */
function bounded(
  { config: { requireTake, maxTake }, refuse }: Walk,
  bound: unknown,
  path: string
): void {
  if (bound === undefined) {
    if (requireTake) refuse("requireTake", path, "is missing");
  } else if (
    maxTake !== undefined &&
    typeof bound === "number" &&
    Math.abs(bound) > maxTake
  )
    refuse("maxTake", path, `is ${bound}, over the ${maxTake} allowed`);
}

/** Refuse a bulk write whose `where` states no condition. */
function conditioned(
  walk: Walk,
  where: unknown,
  path: string,
  rows: string
): void {
  if (isEmptyWhere(where))
    walk.refuse(
      "requireWhere",
      path,
      `states no condition, so it could reach every ${rows}`
    );
}

/** What a list or a single value holds, each with its path. */
const each = (value: unknown, path: string): [unknown, string][] =>
  Array.isArray(value)
    ? value.map((item, index) => [item, `${path}[${index}]`])
    : [[value, path]];

/** The relations of `model` that `value` names, unless it is being read already. */
function related(
  walk: Walk,
  model: AnyModel,
  value: unknown,
  path: string,
  read: (relation: AnyRelation, value: unknown, path: string) => void
): void {
  if (!isRecord(value) || walk.within.has(value)) return;
  walk.within.add(value);
  const relations: Readonly<Record<string, AnyRelation>> =
    model["~"].state.relations;
  for (const [field, relation] of Object.entries(relations))
    if (value[field] !== undefined)
      read(relation, value[field], `${path}.${field}`);
  walk.within.delete(value);
}

/**
 * `read` with the model a relation reads or writes: its one target, or the
 * one of a named variant. A name that is no variant is validation's to refuse.
 */
function targeted(
  { schema }: Walk,
  relation: AnyRelation,
  variant: unknown,
  read: (model: AnyModel) => void
): void {
  const { target: domain } = relation["~"].state;
  let name: string | undefined;
  if (domain.kind === "variants") {
    if (typeof variant !== "string" || !Object.hasOwn(domain.entries, variant))
      return;
    name = variant;
  }
  const settled = relation["~"].settleTarget(name);
  for (const model of Object.values(schema)) if (model === settled) read(model);
}

/** Every relation read an operation's `select` and `include` make. */
function selections(
  walk: Walk,
  model: AnyModel,
  node: Args,
  prefix: string
): void {
  for (const key of ["select", "include"])
    related(walk, model, node[key], `${prefix}${key}`, (relation, value, at) =>
      selected(walk, relation, value, at)
    );
}

/** One relation read: its bound where it reads a list, and the reads inside it. */
function selected(
  walk: Walk,
  relation: AnyRelation,
  value: unknown,
  path: string
): void {
  if (value === false) return;
  const { cardinality, target: domain } = relation["~"].state;
  const many = cardinality === "many";
  const node = isRecord(value) ? value : {};
  const read = (variant: string | undefined, own: unknown, at: string) =>
    targeted(walk, relation, variant, (model) => {
      const args = isRecord(own) ? own : {};
      if (many) {
        // A recursive read takes no `take`: its own budget bounds it.
        const { recurse } = args;
        if (recurse === undefined) bounded(walk, args.take, `${at}.take`);
        else
          bounded(
            walk,
            isRecord(recurse) ? recurse.maxOccurrences : undefined,
            `${at}.recurse.maxOccurrences`
          );
      }
      selections(walk, model, args, `${at}.`);
    });
  if (domain.kind === "model") {
    read(undefined, node, path);
    return;
  }
  // Per variant: a collection reads those `only` names, or all of them, each
  // with its arguments under `variants`.
  const arms = many ? node.variants : node;
  const at = many ? `${path}.variants` : path;
  for (const variant of many && Array.isArray(node.only)
    ? node.only
    : Object.keys(domain.entries))
    read(
      variant,
      isRecord(arms) ? arms[variant] : undefined,
      `${at}.${variant}`
    );
}

/** Every nested write in the rows an operation, or an envelope, writes. */
function writes(
  walk: Walk,
  model: AnyModel,
  envelope: Args,
  prefix: string
): void {
  for (const key of ["data", "create", "update"])
    for (const [row, at] of each(envelope[key], `${prefix}${key}`))
      written(walk, model, row, at);
}

/** The nested writes of one row. */
function written(
  walk: Walk,
  model: AnyModel,
  row: unknown,
  path: string
): void {
  related(walk, model, row, path, (relation, verbs, at) => {
    if (!isRecord(verbs)) return;
    for (const [verb, payloads] of Object.entries(verbs))
      if (payloads !== undefined)
        for (const [payload, inside] of each(payloads, `${at}.${verb}`))
          nested(walk, relation, verb, payload, inside);
  });
}

/** One nested write: its `where` when it is a bulk one, and the rows it writes. */
function nested(
  walk: Walk,
  relation: AnyRelation,
  verb: string,
  payload: unknown,
  path: string
): void {
  const { cardinality, target: domain } = relation["~"].state;
  // A polymorphic relation's payload is an envelope that names its variant.
  const tagged = domain.kind === "variants";
  const envelope = isRecord(payload) ? payload : {};
  if (verb === "updateMany" || (verb === "deleteMany" && tagged))
    conditioned(walk, envelope.where, `${path}.where`, "related row");
  else if (verb === "deleteMany")
    conditioned(walk, payload, path, "related row");
  targeted(walk, relation, envelope.type, (model) => {
    const { scalars, relations } = model["~"].state;
    const bare =
      !tagged &&
      (verb === "create" ||
        (verb === "update" &&
          cardinality === "one" &&
          readToOneUpdateForm(
            payload,
            Object.hasOwn(scalars, "data") || Object.hasOwn(relations, "data")
          ) === "bare"));
    if (bare) written(walk, model, payload, path);
    else writes(walk, model, envelope, `${path}.`);
  });
}
