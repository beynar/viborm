// The actor contract of viborm/permissions (plan §4.2 K2(e)): who calls is a
// `viborm/validation` object schema, and every path a policy reads of it is one
// of its entries. The schema is walked once, at `permissions()`, into the finite tree
// of its paths; a path the tree does not hold is refused where the policy is
// compiled, so a misspelt guard can never fold false at every call.

import type { StandardSchemaV1 } from "@standard-schema/spec";
import { ClientInitializationError } from "../errors";
import type { VibSchema } from "../validation";
import { v } from "../validation/primitives/v";

/** The paths below one actor value: named keys, or any key of a record. */
interface Paths {
  readonly keys?: ReadonlyMap<string, Paths>;
  readonly any?: Paths;
  readonly item?: Paths;
}

/** The members of a validation schema the walk reads. */
interface Walked {
  readonly type?: string;
  readonly entries?: Readonly<Record<string, unknown>>;
  readonly options?: NonNullable<Parameters<typeof v.object>[1]>;
  readonly wrapped?: unknown;
  readonly value?: unknown;
  readonly item?: unknown;
}

/** Schemas a path passes through without naming a key. */
const WRAPPERS = new Set(["optional", "nullable", "lazyRef"]);

export function refuse(
  message: string,
  model?: string,
  cause?: unknown
): never {
  throw new ClientInitializationError(`viborm/permissions: ${message}`, {
    meta: { extension: "viborm.permissions", ...(model && { model }) },
    ...(cause !== undefined && {
      cause:
        cause instanceof Error
          ? cause
          : new Error("A non-Error value was thrown.", { cause }),
    }),
  });
}

/** bindingSchema already resolved thunks and refused cycles. */
function walk(input: unknown, at: string): Paths {
  let schema = input;
  for (;;) {
    // A viborm/validation schema, read for its kind and what it wraps.
    const { type, wrapped } = schema as Walked;
    if (type === undefined || !WRAPPERS.has(type)) break;
    schema = wrapped;
  }
  // The same schema, unwrapped, read for its children.
  const { type, entries, options, value, item } = schema as Walked;
  if (type !== "object" && type !== "record" && type !== "array") return {};
  let paths: Paths;
  if (type === "array") paths = { item: walk(item, `${at}[]`) };
  else if (type === "record") paths = { any: walk(value, `${at}.*`) };
  else {
    if (options?.strict === false)
      refuse(
        `the actor schema admits unknown keys at "${at}": a path it does not declare would be read`
      );
    paths = {
      keys: new Map(
        Object.entries(entries!)
          .filter(([key]) => !options?.omit?.includes(key))
          .map(([key, entry]) => [
            key,
            walk(entry, at === "actor" ? key : `${at}.${key}`),
          ])
      ),
    };
  }
  return options?.array ? { item: paths } : paths;
}

/** One actor declaration's path vocabulary and binding boundary. */
export interface ActorContract {
  readonly hasPath: (path: string) => boolean;
  readonly schema: StandardSchemaV1;
}

/** Whether a normalized schema takes `undefined`: published, or the literal itself. */
const acceptsUndefined = (value: VibSchema): boolean => {
  // A schema that takes `undefined` publishes it; any other has neither key.
  const shape = value as VibSchema & {
    acceptsUndefined?: boolean;
    value?: unknown;
  };
  return (
    shape.acceptsUndefined === true ||
    (shape.type === "literal" && shape.value === undefined)
  );
};

/** Normalize structural actor objects once; native validation owns parsing. */
function bindingSchema(
  input: unknown,
  memo = new WeakMap<object, VibSchema>(),
  open = new Set<object>(),
  at = "actor"
): VibSchema {
  // A viborm/validation schema, or a thunk of one, read structurally: what
  // is not one is refused below by its kind.
  const schema = (typeof input === "function" ? input() : input) as VibSchema &
    Walked & {
      readonly key?: VibSchema<string, string>;
      readonly default?: unknown;
      readonly schema?: unknown;
      readonly actions?: readonly {
        readonly type: "transform";
        readonly transform: (value: unknown) => unknown;
      }[];
    };
  const held = memo.get(schema);
  if (held !== undefined) return held;
  if (open.has(schema))
    refuse(
      `the actor schema is recursive at "${at}": its paths are not finite`
    );
  open.add(schema);
  const child = (value: unknown, path = at) =>
    bindingSchema(value, memo, open, path);
  const { type } = schema;
  let result: VibSchema = schema;
  if (type === "object") {
    const { transform, refuse: refusal, ...options } = schema.options ?? {};
    const sparse = options.partial !== false && options.atLeast === undefined;
    // Native required-object parsing is dense. Keep the original sparse
    // shape at the user callbacks and output boundary: absent optionals must
    // not become undefined-valued properties (including in cache identities).
    const prune = (value: unknown): Record<string, unknown> => {
      // The native parser owns this fresh object; preserve its identity for
      // refuse, transform and the result, without touching caller input.
      const parsed = value as Record<string, unknown>;
      for (const key of Object.keys(parsed))
        if (parsed[key] === undefined) delete parsed[key];
      return parsed;
    };
    result = v.object(
      Object.fromEntries(
        Object.entries(schema.entries!).map(([key, value]) => [
          key,
          child(value, at === "actor" ? key : `${at}.${key}`),
        ])
      ),
      {
        ...options,
        partial: false,
        refuse: sparse && refusal ? (value) => refusal(prune(value)) : refusal,
        transform: sparse
          ? (value) => {
              // Refuse already saw the pruned object. Its mutations survive,
              // even if it deliberately introduced an undefined property.
              const parsed = refusal ? value : prune(value);
              return transform ? transform(parsed) : parsed;
            }
          : transform,
      }
    );
    // The normalized object's options always hold a transform of ours.
    if (!(transform || refusal))
      Object.defineProperty(result, "plain", { value: true });
  } else if (type === "optional")
    result = v.optional(child(schema.wrapped), schema.default);
  else if (type === "nullable") result = v.nullable(child(schema.wrapped));
  else if (type === "lazyRef") result = child(schema.wrapped);
  else if (type === "array") result = v.array(child(schema.item));
  else if (type === "record")
    result = v.record(schema.key!, child(schema.value));
  else if (type === "union" && Array.isArray(schema.options))
    result = v.union(schema.options.map((member) => child(member)));
  else if (type === "pipe")
    result = v.pipe(child(schema.schema), ...schema.actions!);
  // These wrappers delegate undefined correctly, but their ordinary object
  // metadata does not publish it. Actor objects require this fact before
  // choosing whether to run a member's validator on a missing key.
  const delegates =
    type === "union"
      ? schema.options
      : type === "pipe"
        ? [schema.schema]
        : type === "nullable"
          ? [schema.wrapped]
          : [];
  if (
    result !== schema &&
    Array.isArray(delegates) &&
    delegates.some((member) => acceptsUndefined(child(member)))
  )
    Object.defineProperty(result, "acceptsUndefined", { value: true });
  open.delete(schema);
  memo.set(schema, result);
  return result;
}

/**
 * The one actor contract supplies both the finite policy path vocabulary and
 * the schema used at binding. Actor objects require their non-optional fields;
 * normalizing structural schemas leaves union selection, defaults, transforms
 * and array/record traversal with their existing native validators.
 */
export function actorContract(schema: unknown): ActorContract {
  // Any value: an object schema is told apart by its `type`.
  if ((schema as Walked | undefined)?.type !== "object")
    refuse("the actor must be a viborm/validation object schema (v.object)");
  const normalized = bindingSchema(schema);
  const root = walk(normalized, "actor");
  return {
    hasPath(path) {
      let at: Paths | undefined = root;
      for (const key of path.split(".")) {
        at = at.keys?.get(key) ?? at.any;
        if (at === undefined) return false;
      }
      return true;
    },
    schema: normalized,
  };
}

/** Whether `T` is one of `Seen`, both ways: a structural subtype is not the same object. */
type IsSeen<T, Seen> = true extends (
  Seen extends unknown
    ? [T] extends [Seen]
      ? [Seen] extends [T]
        ? true
        : false
      : false
    : never
)
  ? true
  : false;

/**
 * Every dotted path of an actor value: a key, or a key and a path below it; a
 * record's keys are any string. The object types already walked stop the walk,
 * so a recursive type ends without a depth number (plan §11.2 F8).
 */
export type ActorPaths<T, Seen = never> = T extends readonly unknown[]
  ? never
  : T extends object
    ? IsSeen<T, Seen> extends true
      ? never
      : string extends keyof T
        ? string
        : {
            [K in keyof T & string]-?:
              | K
              | `${K}.${ActorPaths<NonNullable<T[K]>, Seen | T>}`;
          }[keyof T & string]
    : never;

/**
 * The actor a binding takes: what its schema parses to, read only, where an
 * entry whose value may be `undefined` may also be left out (an optional
 * entry's output keeps its key; `v.object`'s input type makes every key
 * optional).
 */
export type ActorFacts<T> = T extends readonly (infer Item)[]
  ? readonly ActorFacts<Item>[]
  : T extends Date | ((...args: never[]) => unknown)
    ? T
    : T extends object
      ? {
          readonly [K in keyof T as undefined extends T[K]
            ? never
            : K]: ActorFacts<T[K]>;
        } & {
          readonly [K in keyof T as undefined extends T[K]
            ? K
            : never]?: ActorFacts<T[K]>;
        }
      : T;
