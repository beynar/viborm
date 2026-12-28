import type {
  InferInputShape,
  InferOutputShape,
  ThunkCast,
  ValidationIssue,
  ValidationResult,
  VibSchema,
} from "../types";
import { isFunction, isRecord } from "../value-guards";
import {
  collectingAllIssues,
  createSchema,
  issuesUnder,
  withTransform,
  wrapped,
} from "./helpers";
import { answersAbsentWithUndefined } from "./optional";
import { ok } from "./result";

// =============================================================================
// Object Schema Types
// =============================================================================

/**
 * Object entries - a record of field names to schemas or thunks.
 */
export type ObjectEntries = Record<
  string,
  VibSchema<any, any> | ThunkCast<any, any>
>;

/**
 * Options for object schemas.
 */
export interface ObjectOptions<T = unknown, TKeys extends string = string> {
  /** Make all fields optional (default: true) */
  partial?: boolean;
  /** Reject unknown keys (default: true) */
  strict?: boolean;
  /** Make the object itself optional (undefined allowed) */
  optional?: boolean;
  /** Make the object itself nullable (null allowed) */
  nullable?: boolean;
  /** Validate as array of objects */
  array?: boolean;
  /** Default value when undefined/null */
  default?: T | (() => T);
  /** Transform output */
  transform?: (value: T) => T;
  /** Object name for circular references in json schema*/
  name?: string;
  /** Object description for json schema*/
  description?: string;
  /** Require at least these specific keys (works with partial: true) */
  atLeast?: TKeys[];
  /** Require at least one key from each group to be present */
  requiresOneOf?: readonly (readonly TKeys[])[];
  /** Require one key set from each group; all keys in the chosen set must be present */
  requiresOneOfKeySets?: readonly (readonly (readonly TKeys[])[])[];
  /** Omit these keys entirely from the type and validation */
  omit?: TKeys[];
  /** Require at least one key to be present (object cannot be empty) */
  nonEmpty?: boolean;
  /**
   * The WHOLE-OBJECT refusal this object owns, with its own sentence.
   *
   * `atLeast`, `requiresOneOf` and `nonEmpty` each answer one shape of "which
   * keys must be here", and each answers it with the primitive's own generic
   * message. A completeness rule that reads more than key presence — "this
   * filter states no OPERATION" (`path`/`mode` are modifiers, not operations),
   * "this `mode` governs nothing here", "this `by` names the same column
   * twice" — has no key-level spelling, and the ones that do still have a
   * REGISTERED sentence the generic message cannot spell.
   *
   * So one hook: it runs after every member validated, over the validated
   * output (a key spelled `undefined` is already absent there, which is the
   * `{ f: undefined }` ≡ `{}` rule the whole surface follows), and returns the
   * refusal sentence, an issue carrying the path of the key that is wrong, or
   * `undefined`. It is deliberately NOT part of the
   * inferred input type: these are runtime completeness facts about a
   * recursive filter surface, and distributing them into the type would turn
   * every filter object into a union of one variant per operator.
   */
  refuse?: (
    value: Record<string, unknown>
  ) => string | ValidationIssue | undefined;
  /**
   * The name this object's fields are provided under: inside
   * {@link parseProviding}, a required field the caller's context provides
   * under it may be absent (the required-field check and the
   * `requiresOneOfKeySets` check count it as given), and a key it adds is
   * admitted with its validator; outside, it changes nothing. It shapes no
   * input type.
   */
  provides?: string | undefined;
}

/**
 * What the caller's context says of one key of the object a `provides` name
 * names: `true` when it writes that required field itself, a validator when
 * it adds that key to the ones the object declares.
 */
type ProvidedFields = (
  name: string,
  field: string
) => boolean | ((value: unknown) => ValidationResult<unknown>) | undefined;

/**
 * The provided fields of the parse in progress. Set by
 * {@link parseProviding} for one synchronous parse and restored, to the
 * enclosing parse's value or to `undefined`, in its `finally`: no field is
 * provided outside it, after it throws, or to another call.
 */
let provided: ProvidedFields | undefined;

/** Does the parse in progress provide `field` of the object named `name`? */
const isProvided = (name: string | undefined, field: string): boolean =>
  name !== undefined && provided?.(name, field) === true;

/** The validator of a key the parse in progress adds to the object named `name`. */
const added = (name: string | undefined, key: string) => {
  const answer = name === undefined ? undefined : provided?.(name, key);
  return typeof answer === "function" ? answer : undefined;
};

/**
 * Run `parse` where `fields` are provided by the caller's context: an object
 * whose `provides` name they list takes such a required field as absent, not
 * missing, so the caller may leave it out (someone else writes it after the
 * parse). `parse` must be synchronous: the context lives until it returns or
 * throws and is then restored, so a nested call sees its own fields and its
 * caller's come back after it.
 */
export function parseProviding<T>(fields: ProvidedFields, parse: () => T): T {
  const outer = provided;
  // An enclosing parse's fields stay provided: a stamped create may also
  // name a projection key.
  provided = outer
    ? (name, field) => fields(name, field) || outer(name, field)
    : fields;
  try {
    return parse();
  } finally {
    provided = outer;
  }
}

/**
 * Omit specific keys from a type entirely.
 * Preserves optionality of remaining keys.
 */
type VOmit<T, K extends string> = {
  [P in keyof T as P extends K ? never : P]: T[P];
};

type OmittedKeyUnion<TKeys> = TKeys extends readonly PropertyKey[]
  ? Extract<TKeys[number], string>
  : never;

type KeepRequirementGroup<
  Group,
  OmittedKeys extends string,
> = Group extends readonly string[]
  ? [Extract<Group[number], OmittedKeys>] extends [never]
    ? Group
    : never
  : never;

type KeepRequirementKeySetGroup<
  Group,
  OmittedKeys extends string,
> = Group extends readonly (readonly string[])[]
  ? [Extract<Group[number][number], OmittedKeys>] extends [never]
    ? Group
    : never
  : never;

type ActiveRequirementGroups<
  Groups,
  OmittedKeys extends string,
> = Groups extends readonly [
  infer Group extends readonly string[],
  ...infer Rest extends readonly (readonly string[])[],
]
  ? KeepRequirementGroup<Group, OmittedKeys> extends never
    ? ActiveRequirementGroups<Rest, OmittedKeys>
    : readonly [
        KeepRequirementGroup<Group, OmittedKeys>,
        ...ActiveRequirementGroups<Rest, OmittedKeys>,
      ]
  : Groups extends readonly (infer Group extends readonly string[])[]
    ? readonly Exclude<KeepRequirementGroup<Group, OmittedKeys>, never>[]
    : readonly [];

type ActiveRequirementKeySetGroups<
  Groups,
  OmittedKeys extends string,
> = Groups extends readonly [
  infer Group extends readonly (readonly string[])[],
  ...infer Rest extends readonly (readonly (readonly string[])[])[],
]
  ? KeepRequirementKeySetGroup<Group, OmittedKeys> extends never
    ? ActiveRequirementKeySetGroups<Rest, OmittedKeys>
    : readonly [
        KeepRequirementKeySetGroup<Group, OmittedKeys>,
        ...ActiveRequirementKeySetGroups<Rest, OmittedKeys>,
      ]
  : Groups extends readonly (infer Group extends
        readonly (readonly string[])[])[]
    ? readonly Exclude<KeepRequirementKeySetGroup<Group, OmittedKeys>, never>[]
    : readonly [];

type ActiveOmitRequirements<TOpts, OmittedKeys extends string> = Omit<
  TOpts,
  "requiresOneOf" | "requiresOneOfKeySets"
> &
  (TOpts extends {
    requiresOneOf: infer Groups extends readonly (readonly string[])[];
  }
    ? {
        requiresOneOf: ActiveRequirementGroups<Groups, OmittedKeys>;
      }
    : unknown) &
  (TOpts extends {
    requiresOneOfKeySets: infer Groups extends
      readonly (readonly (readonly string[])[])[];
  }
    ? {
        requiresOneOfKeySets: ActiveRequirementKeySetGroups<
          Groups,
          OmittedKeys
        >;
      }
    : unknown);

/**
 * Compute input type based on partial option.
 * Default is partial: true, so only non-partial when explicitly { partial: false }
 * If atLeast is specified, those keys are required even when partial: true
 * If omit is specified, those keys are removed from the type entirely
 */
type ComputeObjectInput<TEntries, TOpts> = TOpts extends {
  omit: infer OmitKeys extends readonly string[];
}
  ? TOpts extends { partial: false }
    ? ApplyRequiresOneOf<
        VOmit<InferInputShape<TEntries>, OmitKeys[number]>,
        ActiveOmitRequirements<TOpts, OmitKeys[number]>
      >
    : TOpts extends { atLeast: infer Keys extends readonly string[] }
      ? ApplyRequiresOneOf<
          VOmit<
            RequireKeys<Partial<InferInputShape<TEntries>>, Keys[number]>,
            OmitKeys[number]
          >,
          ActiveOmitRequirements<TOpts, OmitKeys[number]>
        >
      : ApplyRequiresOneOf<
          VOmit<Partial<InferInputShape<TEntries>>, OmitKeys[number]>,
          ActiveOmitRequirements<TOpts, OmitKeys[number]>
        >
  : TOpts extends { partial: false }
    ? ApplyRequiresOneOf<InferInputShape<TEntries>, TOpts>
    : TOpts extends { atLeast: infer Keys extends readonly string[] }
      ? ApplyRequiresOneOf<
          RequireKeys<Partial<InferInputShape<TEntries>>, Keys[number]>,
          TOpts
        >
      : ApplyRequiresOneOf<Partial<InferInputShape<TEntries>>, TOpts>;

/**
 * Compute output type based on entries.
 * Unlike input, output doesn't use Partial - each field's schema determines
 * whether its output includes undefined (based on whether it has a default).
 */
type ComputeObjectOutput<TEntries, _TOpts> = InferOutputShape<TEntries>;

/**
 * Make specific keys required in an otherwise partial object.
 * Uses a mapped type instead of Omit & Required<Pick> to reduce type depth.
 */
type RequireKeys<T, K extends string> = {
  [P in keyof T as P extends K ? never : P]?: T[P];
} & {
  [P in keyof T as P extends K ? P : never]-?: T[P];
};

type RequireOneKey<T, K extends PropertyKey> = T extends unknown
  ? K extends keyof T
    ? RequireKeys<T, Extract<K, string>>
    : never
  : never;

type ApplyRequiresOneOf<T, TOpts> = TOpts extends {
  requiresOneOf: infer Groups extends readonly (readonly string[])[];
}
  ? ApplyRequiresOneOfKeySets<ApplyRequiresOneOfGroups<T, Groups>, TOpts>
  : ApplyRequiresOneOfKeySets<T, TOpts>;

type ApplyRequiresOneOfGroups<T, Groups> = Groups extends readonly [
  infer Group extends readonly string[],
  ...infer Rest extends readonly (readonly string[])[],
]
  ? ApplyRequiresOneOfGroups<RequireOneKey<T, Group[number]>, Rest>
  : Groups extends readonly (infer Group extends readonly string[])[]
    ? [Group[number]] extends [never]
      ? T
      : RequireOneKey<T, Group[number]>
    : T;

type ApplyRequiresOneOfKeySets<TCurrent, TOpts> = TOpts extends {
  requiresOneOfKeySets: infer Groups extends
    readonly (readonly (readonly string[])[])[];
}
  ? ApplyRequiresOneOfKeySetGroups<TCurrent, Groups>
  : TCurrent;

type RequireKeySet<T, K extends PropertyKey> = T extends unknown
  ? RequireKeys<T, Extract<K, string>>
  : never;

type RequireOneKeySet<T, Alternatives> = [Alternatives] extends [never]
  ? T
  : Alternatives extends readonly []
    ? never
    : Alternatives extends readonly [
          infer KeySet extends readonly string[],
          ...infer Rest extends readonly (readonly string[])[],
        ]
      ? RequireKeySet<T, KeySet[number]> | RequireOneKeySet<T, Rest>
      : Alternatives extends readonly (infer KeySet extends readonly string[])[]
        ? KeySet extends unknown
          ? [KeySet[number]] extends [never]
            ? T
            : RequireKeySet<T, KeySet[number]>
          : never
        : T;

type UnionToIntersection<T> = (
  T extends unknown
    ? (value: T) => void
    : never
) extends (value: infer I) => void
  ? I
  : never;

// T already supplies the full shape. Requiring a group only needs its own
// alternatives, otherwise each foreign key expands every nested create.
type RequireEveryKeySetGroup<T, Group> =
  UnionToIntersection<
    Group extends readonly (readonly string[])[]
      ? {
          value: RequireOneKeySet<
            Pick<T, Extract<Group[number][number], keyof T>>,
            Group
          >;
        }
      : never
  > extends { value: infer I }
    ? I & T
    : T;

type ApplyRequiresOneOfKeySetGroups<T, Groups> = Groups extends readonly [
  infer Group extends readonly (readonly string[])[],
  ...infer Rest extends readonly (readonly (readonly string[])[])[],
]
  ? ApplyRequiresOneOfKeySetGroups<RequireOneKeySet<T, Group>, Rest>
  : Groups extends readonly (infer Group extends
        readonly (readonly string[])[])[]
    ? [Group] extends [never]
      ? T
      : RequireEveryKeySetGroup<T, Group>
    : T;

/**
 * Apply wrapper options (optional, nullable, array) to input type.
 * Input accepts undefined when optional (even with default).
 */
type ApplyObjectOptionsInput<TBase, TOpts> = TOpts extends { array: true }
  ? TOpts extends { optional: true }
    ? TOpts extends { nullable: true }
      ? TBase[] | undefined | null
      : TBase[] | undefined
    : TOpts extends { nullable: true }
      ? TBase[] | null
      : TBase[]
  : TOpts extends { optional: true }
    ? TOpts extends { nullable: true }
      ? TBase | undefined | null
      : TBase | undefined
    : TOpts extends { nullable: true }
      ? TBase | null
      : TBase;

/**
 * Apply wrapper options (optional, nullable, array) to output type.
 * When a default is provided, undefined is not included in output
 * (the default will always be applied).
 */
type ApplyObjectOptionsOutput<TBase, TOpts> = TOpts extends { array: true }
  ? TOpts extends { optional: true }
    ? TOpts extends { default: any }
      ? TOpts extends { nullable: true }
        ? TBase[] | null
        : TBase[]
      : TOpts extends { nullable: true }
        ? TBase[] | undefined | null
        : TBase[] | undefined
    : TOpts extends { nullable: true }
      ? TBase[] | null
      : TBase[]
  : TOpts extends { optional: true }
    ? TOpts extends { default: any }
      ? TOpts extends { nullable: true }
        ? TBase | null
        : TBase
      : TOpts extends { nullable: true }
        ? TBase | undefined | null
        : TBase | undefined
    : TOpts extends { nullable: true }
      ? TBase | null
      : TBase;

/**
 * Object schema interface.
 */
export interface ObjectSchema<
  TEntries,
  TOpts extends ObjectOptions | undefined = undefined,
  TInput = ApplyObjectOptionsInput<ComputeObjectInput<TEntries, TOpts>, TOpts>,
  TOutput = ApplyObjectOptionsOutput<
    ComputeObjectOutput<TEntries, TOpts>,
    TOpts
  >,
> extends VibSchema<TInput, TOutput> {
  readonly type: "object";
  readonly entries: TEntries;
  readonly options: TOpts;
  readonly parse: VibSchema<TInput, TOutput>["~standard"]["validate"];
  /** Extend this schema with additional entries */
  extend<
    TNewEntries extends ObjectEntries,
    TNewTOpts extends ObjectOptions | undefined = undefined,
  >(
    newEntries: TNewEntries,
    options?: TNewTOpts
  ): ObjectSchema<TEntries & TNewEntries, TOpts & TNewTOpts>;
}

/** An object schema whose parser omits keys from both its input and output. */
export type OmittedObjectSchema<
  TEntries,
  TOpts extends ObjectOptions | undefined,
  TKeys extends readonly PropertyKey[] | undefined,
> = ObjectSchema<
  TEntries,
  TOpts,
  ApplyObjectOptionsInput<ComputeObjectInput<TEntries, TOpts>, TOpts>,
  ApplyObjectOptionsOutput<
    VOmit<InferOutputShape<TEntries>, OmittedKeyUnion<TKeys>>,
    TOpts
  >
>;

// =============================================================================
// Object Schema Implementation
// =============================================================================

// Pre-computed error for fast path (frozen — shared across all callers)
const OBJECT_TYPE_ERROR = Object.freeze({
  issues: Object.freeze([Object.freeze({ message: "Expected object" })]),
});

const EMPTY: readonly never[] = Object.freeze([]);
const EMPTY_MAP: ReadonlyMap<string, number> = Object.freeze(new Map());
const UNREAD = Symbol("unread");

function createObjectValidator(
  entries: ObjectEntries,
  options: ObjectOptions = {}
): (value: unknown) => ValidationResult<Record<string, unknown>> {
  const {
    partial = true,
    strict = true,
    atLeast,
    requiresOneOf,
    requiresOneOfKeySets,
    omit,
    nonEmpty,
    refuse,
    provides,
  } = options;
  let keys: readonly string[] = EMPTY;
  let keyIndex = EMPTY_MAP;
  let validates: readonly ((value: unknown) => any)[] = EMPTY;
  let activeOneOf: ObjectOptions["requiresOneOf"];
  let activeKeySets: ObjectOptions["requiresOneOfKeySets"];
  let runOnMissingIdx: readonly number[] = EMPTY;
  let acceptsUndefined: readonly boolean[] = EMPTY;
  let requiredByAtLeast: readonly boolean[] | null = null;
  let scratchTemplate: readonly unknown[] | undefined;
  let scratchIdx: ReadonlyMap<string, number> | undefined;
  let protoKeys: ReadonlySet<string> | undefined;

  let resolve: (() => void) | undefined = () => {
    resolve = undefined;
    const omitSet = omit ? new Set(omit) : null;
    const ks = Object.keys(entries).filter((k) => !omitSet?.has(k));
    const atLeastSet = atLeast ? new Set(atLeast) : null;
    const ki = new Map<string, number>();
    const vs: ((value: unknown) => any)[] = new Array(ks.length);
    const fullPartial = partial && !atLeastSet;
    const oneOf = requiresOneOf?.filter((g) => !g.some((k) => omitSet?.has(k)));
    const keySets = requiresOneOfKeySets?.filter(
      (g) => !g.some((s) => s.some((k) => omitSet?.has(k)))
    );
    const missingIdx: number[] | undefined = fullPartial ? [] : undefined;
    const accUndef: boolean[] | undefined = fullPartial
      ? undefined
      : new Array(ks.length);

    keys = ks;
    keyIndex = ki;
    validates = vs;
    activeOneOf = oneOf;
    activeKeySets = keySets;
    runOnMissingIdx = missingIdx ?? EMPTY;
    acceptsUndefined = accUndef ?? EMPTY;
    requiredByAtLeast =
      !fullPartial && partial && atLeastSet
        ? ks.map((k) => atLeastSet.has(k))
        : null;

    for (let i = 0; i < ks.length; i++) {
      const k = ks[i]!;
      ki.set(k, i);
      const entry = entries[k]!;
      const schema = isFunction(entry)
        ? (entry as () => VibSchema<any, any>)()
        : entry;
      vs[i] = schema["~standard"].validate;
      const au =
        (schema as { acceptsUndefined?: boolean }).acceptsUndefined === true;
      if (missingIdx) {
        if (au && !absentStaysAbsent(schema)) missingIdx.push(i);
      } else {
        accUndef![i] = au;
      }
    }

    const si = new Map<string, number>();
    const reg = (k: string) => {
      if (!si.has(k)) si.set(k, si.size);
    };
    for (const g of oneOf ?? EMPTY) for (const k of g) reg(k);
    for (const g of keySets ?? EMPTY)
      for (const s of g) for (const k of s) reg(k);
    for (const i of runOnMissingIdx) reg(ks[i]!);
    if (si.size > 0) {
      scratchTemplate = new Array(si.size).fill(UNREAD);
      scratchIdx = si;
    }

    let colliding: Set<string> | undefined;
    const noteKey = (k: string) => {
      if (k in Object.prototype) (colliding ??= new Set()).add(k);
    };
    for (const k of ks) noteKey(k);
    for (const g of oneOf ?? EMPTY) for (const k of g) noteKey(k);
    for (const g of keySets ?? EMPTY)
      for (const s of g) for (const k of s) noteKey(k);
    protoKeys = colliding;
  };

  type Result = ValidationResult<Record<string, unknown>>;

  const readSafe = (input: Record<string, unknown>, key: string): unknown =>
    protoKeys?.has(key) && !Object.hasOwn(input, key) ? undefined : input[key];

  const readInput = (
    input: Record<string, unknown>,
    key: string,
    scratch: unknown[] | undefined
  ): unknown => {
    const i = scratch ? scratchIdx!.get(key) : undefined;
    if (i === undefined) return readSafe(input, key);
    const s = scratch![i];
    return s !== UNREAD ? s : (scratch![i] = readSafe(input, key));
  };

  const checkRequirements =
    nonEmpty === true || requiresOneOf || requiresOneOfKeySets
      ? (
          input: Record<string, unknown>,
          scratch: unknown[] | undefined
        ): ValidationIssue[] | undefined => {
          if (nonEmpty === true) {
            let any = false;
            for (const _ in input) {
              any = true;
              break;
            }
            if (!any) return [{ message: "Object cannot be empty" }];
          }
          for (const g of activeOneOf ?? EMPTY) {
            if (!g.some((k) => readInput(input, k, scratch) !== undefined))
              return [
                { message: `Missing required field: one of ${g.join(", ")}` },
              ];
          }
          for (const g of activeKeySets ?? EMPTY) {
            if (
              !g.some((ks) =>
                ks.every(
                  (k) =>
                    readInput(input, k, scratch) !== undefined ||
                    isProvided(provides, k)
                )
              )
            )
              return [
                {
                  message: `Missing required fields: one of ${g.map((ks) => ks.join(", ")).join(" or ")}`,
                },
              ];
          }
          return undefined;
        }
      : undefined;

  const precheck = (
    input: Record<string, unknown>,
    scratch: unknown[] | undefined
  ): ValidationIssue[] | undefined => {
    const issues = strict
      ? unknownKeyIssues(input, keyIndex, provides)
      : undefined;
    if (issues && !collectingAllIssues()) return issues;
    const unmet = checkRequirements?.(input, scratch);
    return unmet ? gathered(issues, unmet) : issues;
  };

  const settle = (
    issues: ValidationIssue[] | undefined,
    output: Record<string, unknown>
  ): Result => {
    if (issues) return { issues };
    const r = refuse?.(output);
    return r
      ? { issues: [typeof r === "string" ? { message: r } : r] }
      : { value: output };
  };

  const failFirst = (
    input: Record<string, unknown>,
    found: ValidationIssue[]
  ): Result => ({
    issues:
      (strict ? unknownKeyIssues(input, keyIndex, provides) : undefined) ??
      found,
  });

  if (partial && !atLeast) {
    return (value: unknown): Result => {
      if (!isRecord(value)) return OBJECT_TYPE_ERROR as Result;
      const input = value as Record<string, unknown>;
      resolve?.();
      const scratch = scratchTemplate?.slice();
      const collectAll = collectingAllIssues();
      let issues = collectAll
        ? precheck(input, scratch)
        : checkRequirements?.(input, scratch);
      if (issues && !collectAll) return failFirst(input, issues);
      const output: Record<string, unknown> = {};
      for (const key in input) {
        const i = keyIndex.get(key);
        const validate = i === undefined ? added(provides, key) : validates[i];
        if (validate === undefined) {
          if (strict && !collectAll) return { issues: [unknownKey(key)] };
          continue;
        }
        const inputValue = readInput(input, key, scratch);
        if (inputValue === undefined) continue;
        const result = validate(inputValue);
        if (result.issues) {
          const sub = issuesUnder(key, result.issues);
          if (!collectAll) return failFirst(input, sub);
          issues = gathered(issues, sub);
          continue;
        }
        if (result.value !== undefined) output[key] = result.value;
      }
      for (const i of runOnMissingIdx) {
        const key = keys[i]!;
        if (readInput(input, key, scratch) !== undefined) continue;
        const result = validates[i]!(undefined);
        if (result.issues) {
          issues = gathered(issues, issuesUnder(key, result.issues));
          if (!collectAll) return { issues };
          continue;
        }
        if (result.value !== undefined) output[key] = result.value;
      }
      return settle(issues, output);
    };
  }

  return (value: unknown): Result => {
    if (!isRecord(value)) return OBJECT_TYPE_ERROR as Result;
    const input = value as Record<string, unknown>;
    resolve?.();
    const scratch = scratchTemplate?.slice();
    const collectAll = collectingAllIssues();
    let issues = precheck(input, scratch);
    if (issues && !collectAll) return { issues };
    const output: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const inputValue = readInput(input, key, scratch);
      if (inputValue === undefined) {
        if (isProvided(provides, key)) {
          output[key] = undefined;
          continue;
        }
        if (
          (!partial || requiredByAtLeast?.[i] === true) &&
          !acceptsUndefined[i]
        ) {
          issues = gathered(issues, [
            { message: `Missing required field: ${key}`, path: [key] },
          ]);
          if (!collectAll) return { issues };
          continue;
        }
        if (!acceptsUndefined[i]) {
          output[key] = undefined;
          continue;
        }
      }
      const result = validates[i]!(inputValue);
      if (result.issues) {
        issues = gathered(issues, issuesUnder(key, result.issues));
        if (!collectAll) return { issues };
        continue;
      }
      output[key] = result.value;
    }
    return settle(issues, output);
  };
}

/**
 * Does `schema` answer an absent value with `undefined` and nothing else? The
 * validator of a `v.optional` without a default does (`optional.ts`; a schema
 * that replaced it is asked as before), and a fully partial object leaves out
 * a member whose value is `undefined`, so such a member need not run when its
 * key is absent. Every relation node declares one (`recurse`), and a `where`
 * one per field: running them was 15 % of a three-level include's validation
 * and 30 % of a one-field `where`'s (2026-11-16).
 */
function absentStaysAbsent(schema: VibSchema<any, any>): boolean {
  return answersAbsentWithUndefined(schema["~standard"].validate);
}

/** `found` after the issues a parse has already gathered, if any. */
function gathered(
  issues: ValidationIssue[] | undefined,
  found: ValidationIssue[]
): ValidationIssue[] {
  if (!issues) return found;
  issues.push(...found);
  return issues;
}

const unknownKey = (key: string): ValidationIssue => ({
  message: `Unknown key: ${key}`,
  path: [key],
});

/** The unknown keys of a strict object: the first, or every one when collecting. */
function unknownKeyIssues(
  input: Record<string, unknown>,
  keyIndex: ReadonlyMap<string, number>,
  provides: string | undefined
): ValidationIssue[] | undefined {
  let issues: ValidationIssue[] | undefined;
  for (const key in input) {
    if (keyIndex.has(key) || added(provides, key)) continue;
    (issues ??= []).push(unknownKey(key));
    if (!collectingAllIssues()) break;
  }
  return issues;
}

/**
 * Create an object schema.
 *
 * IMPORTANT: No constraint on TEntries to allow circular reference resolution.
 * The identity conditional (R extends infer _ ? _ : never) defers type evaluation.
 *
 * @param entries - Object schema entries
 * @param options - Schema options
 *   - `strict` (default: true) - Reject unknown keys
 *   - `partial` (default: true) - Make all fields optional
 *   - `optional` - Allow undefined
 *   - `nullable` - Allow null
 *   - `array` - Validate as array of objects
 *   - `default` - Default value
 *   - `transform` - Transform output
 *
 * @example
 * // Basic object (strict by default)
 * const user = v.object({
 *   name: v.string(),
 *   age: v.number(),
 * });
 *
 * // Circular references
 * const node = v.object({
 *   value: v.string(),
 *   child: () => node,  // Thunk
 * });
 */
export function object<TEntries>(
  entries: TEntries
): ObjectSchema<TEntries, undefined>;
export function object<TEntries, const TOpts extends ObjectOptions | undefined>(
  entries: TEntries,
  options?: TOpts
): ObjectSchema<TEntries, TOpts>;
export function object<
  TEntries, // NO constraint - critical for circular references
  const TOpts extends ObjectOptions | undefined,
  R = ObjectSchema<TEntries, TOpts>,
>(entries: TEntries, options?: TOpts): R extends infer _ ? _ : never {
  const {
    default: fallback,
    optional,
    nullable,
    array,
    transform,
  } = options ?? {};
  const parsed = createObjectValidator(entries as ObjectEntries, options);
  let validate = wrapped(
    transform ? withTransform(parsed, transform) : parsed,
    array,
    nullable,
    optional
  );
  // An object's default answers an absent optional value as it stands: it
  // does not cross the parser, and without `optional` it is never read.
  if (optional === true && fallback !== undefined) {
    const present = validate;
    const getDefault = isFunction(fallback) ? fallback : () => fallback;
    validate = (value) =>
      value === undefined ? ok(getDefault()) : present(value);
  }

  return Object.assign(createSchema("object", validate), {
    entries,
    options,
    acceptsUndefined: optional === true || fallback !== undefined,
    extend: (newEntries: ObjectEntries) =>
      object({ ...entries, ...newEntries } as any, options),
  }) as R extends infer _ ? _ : never;
}
