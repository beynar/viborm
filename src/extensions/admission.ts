/**
 * Each predicate of a rule admitted once, when its extension is applied,
 * through its model's `where` schema: a misspelt key fails here, never at
 * the first read, and the engine prepares what a caller's `where` would be
 * (K1(a)). The words are read as they are: `arg` and `now` are call values
 * (parameters), `row` an enclosing column, `when`, `unless` and `provided`
 * conditions folded per call, `exists` another model's rows.
 */

import type { Schema } from "@client/types";
import { ClientInitializationError } from "@errors";
import type {
  CallRows,
  JudgedEntry,
  RowDomain,
} from "@query-engine/raptor3/shared/row-scope";
import type { Input } from "@query-engine/raptor3/shared/schema";
import { memo } from "@query-engine/raptor3/shared/schema";
import { isFieldRef } from "@schema/field-ref";
import type { AnyModel, ModelState } from "@schema/model";
import { isPlainRecord } from "@schema/relation/terminal";
import { isSql } from "@sql";
import { createSchemaRegistry } from "@validation/builder";
import type { ModelSchemas } from "@validation/model";
import {
  fail,
  issuesUnder,
  ok,
  validateArray,
  validateSchema,
} from "@validation/primitives/helpers";
import { runInOperandScope } from "@validation/primitives/operand";
import {
  type AdmittedFilters,
  admitConditionNode,
  admittingDomainPredicate,
  type FilterWord,
  valueNodeOf,
} from "@validation/primitives/parameter";
import type { SchemaRegistryLookup, ValidationResult } from "@validation/types";
import { isRecord } from "@validation/value-guards";
import type { AdmittedArgs } from "./arguments";
import type { ResolvedExtensionChain } from "./chain-state";
import type { Projection } from "./projection";
import type { PreparedDomain } from "./row-domain";
import { type Admitting, PredicateWord } from "./rule-words";

/**
 * What predicates read of their call, as admission makes their parameters:
 * each argument they name, and `undefined` for the call's instant.
 */
export type References = Set<string | undefined>;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * One model's entry of one rule layer beyond its filters, as its words
 * wrote it (`JudgedEntry` with its predicates raw): admitted, it is the
 * layer's `JudgedEntry`. An entry given lazily holds its filters here too,
 * since what filters is bound before any entry is resolved.
 */
export type EntryDraft = Mutable<Omit<JudgedEntry<unknown>, "cycles">> & {
  writes?: Map<string, unknown>;
  moves?: Map<string, unknown>;
  reads?: Map<string, unknown>;
  facts?: Map<string, unknown>;
  /** As written: a list or a function returning one, checked where it is admitted. */
  acyclic?: unknown;
  root?: readonly unknown[];
  related?: readonly unknown[];
};

/**
 * One model's admitted entry, with an entry given lazily's filters and the
 * arguments its predicates name, checked against the chain it is bound to.
 */
export interface AdmittedEntry extends JudgedEntry {
  readonly filters?: Filters;
  readonly references?: readonly (string | undefined)[];
}

/**
 * One extension's rule parts as written, per model: its filters by purpose
 * (each a list of `where`s and words), its other keys and its
 * confinements. A function entry's keys are read when its model is first
 * read.
 */
export interface RuleLayer {
  readonly root: Record<string, unknown[]>;
  readonly related: Record<string, unknown[]>;
  readonly rules: Record<string, EntryDraft | LazyDraft>;
  /** Per model, what its whole-table sets hold: written by `within`. */
  confine?: Record<string, unknown>;
  /**
   * What admits and binds `rules`: set by the words that write them
   * (`entries.ts`), so a rule that only filters holds none of that code.
   */
  host?: EntryHost;
  /** What reads the call, set where an entry read later may read its call. */
  reads?: CallReads;
  /** What judges and projects, brought by the words that ask either. */
  brings?: {
    judge?: JudgedEntry["judge"];
    project?: (domain: PreparedDomain) => Projection;
    /** What prepares a call's domains where a layer takes rows by `only`. */
    prepare?: CallRows["prepare"];
    /** What refuses one model's projection keys across the chain's layers. */
    keys?: (
      model: string,
      layers: readonly (JudgedEntry | undefined)[]
    ) => void;
    /** Some entry is given lazily: brought by `lazy`. */
    lazy?: true;
    /** What admits and binds the confinements, brought by `within`. */
    confines?: Confines;
  };
}

/** What `within` brings: its predicates admitted, and the chain's bound. */
export interface Confines {
  admit(
    admission: Admission,
    written: Readonly<Record<string, unknown>>,
    references: References
  ): Record<string, Input>;
  bind(layers: readonly AdmittedLayer[]): Partial<RowDomain>;
}

/**
 * An entry given lazily (`lazy`), as its layer is admitted: what reads it
 * once, the first time its model is read, and checks the arguments it names
 * against each chain it is bound to.
 */
export type LazyDraft = (
  admission: Admission,
  filtersOf: FiltersOf
) => LazyEntry;
/** An entry given lazily as admitted: the entry as `extension` of `chain` reads it. */
export type LazyEntry = (
  chain: ResolvedExtensionChain,
  extension: string
) => AdmittedEntry;

/**
 * What the words that read a call bring (`call-values.ts`): each layer's
 * node read per call, and every call's values carried beside the domain.
 */
export interface CallReads {
  bind(
    chain: ResolvedExtensionChain,
    lazy: boolean,
    domain: RowDomain
  ): {
    readonly domain: RowDomain;
    call(facts: CallRows, values: AdmittedArgs | undefined): CallRows;
  };
}

/** One model's filters by purpose, as admitted. */
export interface Filters {
  readonly root?: Input;
  readonly related?: Input;
}

/** What admits one model's filters, for what admits an entry read later. */
export type FiltersOf = (
  name: string,
  lists: {
    readonly root?: readonly unknown[];
    readonly related?: readonly unknown[];
  },
  references: References,
  of: string
) => Filters;

/** What a layer's entries bind to, for a chain. */
export interface BoundEntries {
  readonly rules?: RowDomain["rules"];
  readonly judge?: RowDomain["judge"];
  readonly project?: RowDomain["project"];
  /** An entry given lazily is read: its calls carry their values. */
  readonly lazy?: boolean;
  /** A model's filters at one layer, held by an entry given lazily. */
  readonly filters?: (model: string, layer: number) => Filters | undefined;
  /** What prepares the call facts, with what the entries judge. */
  readonly prepare: CallRows["prepare"];
}

/**
 * What the words that write entries bring (`entries.ts`): what admits a layer's
 * entries once per schema, and what binds a chain's for its calls.
 */
export interface EntryHost {
  admit(
    admission: Admission,
    layer: RuleLayer,
    filtersOf: FiltersOf,
    references: References
  ): AdmittedLayer["rules"];
  bind(chain: ResolvedExtensionChain): BoundEntries;
}

/**
 * A rule layer as admission left it: per model, its filters by purpose; its
 * other keys per model (a function entry's admitted when first read); its
 * confinements; and the arguments its predicates read.
 */
export interface AdmittedLayer {
  readonly extension: string;
  readonly models: { readonly [model: string]: Filters };
  readonly rules: { readonly [model: string]: AdmittedEntry | LazyEntry };
  /** What admitted `rules`, and binds them. */
  readonly host?: EntryHost;
  /** What reads the call, where some predicate of it reads one. */
  readonly reads?: CallReads;
  /** What judges and projects, brought by the words that ask either. */
  readonly brings?: RuleLayer["brings"];
  readonly confine?: { readonly [model: string]: Input };
  /** What its eager predicates read of their call (`References`). */
  readonly references: readonly (string | undefined)[];
}

/** What admits the predicates of one layer, for what reads a word's keys. */
export interface Admission {
  readonly schema: Schema;
  /**
   * `predicate`, one of model `name`'s, at `place` in the rule, admitted
   * through the model's `where` schema; what it reads of its call is added
   * to `references` as its parameters are made. A sub-predicate parsed
   * before under the same `of` is reused and adds nothing: predicates whose
   * references are told apart take their own `of`.
   */
  readonly admit: (
    name: string,
    place: string,
    predicate: unknown,
    references: References,
    of?: string
  ) => Input;
  readonly refuse: (name: string, place: string, reason: string) => never;
  /** What reads the call, once a predicate admitted reads one. */
  reads?: CallReads;
}

const isKnownWhereKey = (
  scalars: ModelState["scalars"],
  relations: ModelState["relations"],
  key: string
): boolean =>
  Object.hasOwn(scalars, key) ||
  Object.hasOwn(relations, key) ||
  key === "AND" ||
  key === "OR" ||
  key === "NOT";

/**
 * Admit one model's `where` predicate in a single authoritative traversal.
 *
 * Mirrors `scopeOperands(conditionNodeOr(whereSchema, model), model)` while
 * avoiding `registry.getModelSchemas(model)` whenever every visited field is a
 * simple scalar predicate (`null`, `{ not: null }`, `arg(...)`, `now`, `Sql`)
 * or logical combinator (`AND`, `OR`, `NOT`, `when`/`unless`/`provided`).
 * Any complex scalar filter, relation filter, or invalid input delegates only
 * that field's schema lazily, so no object, proxy, getter, or array length is
 * ever inspected twice.
 */
function admitModelWhere(
  model: AnyModel,
  predicate: unknown,
  registry: SchemaRegistryLookup<Schema>,
  at: Admitting,
  seen: AdmittedFilters
): ValidationResult<unknown> {
  const { scalars, relations } = model["~"].state;
  let modelSchemas: ModelSchemas<AnyModel> | undefined;
  const getSchemas = () => (modelSchemas ??= registry.getModelSchemas(model));

  const admitLogical = (
    key: string,
    inputValue: unknown
  ): ValidationResult<unknown> => {
    if (key === "OR") return validateArray(inputValue, walk);
    let isArr: boolean;
    try {
      isArr = Array.isArray(inputValue);
    } catch {
      return fail("Could not inspect array");
    }
    return isArr
      ? validateArray(inputValue, walk)
      : isRecord(inputValue)
        ? walk(inputValue)
        : fail("Expected object, or Expected array");
  };

  const admitScalar = (
    key: string,
    inputValue: unknown
  ): ValidationResult<unknown> => {
    const scalar = scalars[key]!["~"].state;
    const { type } = scalar;
    if (scalar.schema === undefined && !scalar.array && type !== "json") {
      if (inputValue === null && scalar.nullable) return ok({ equals: null });
      const canCompare =
        type !== "blob" && type !== "vector" && type !== "point";
      if (canCompare && typeof inputValue === "object" && inputValue !== null) {
        const param = valueNodeOf(inputValue);
        if (param !== undefined) return ok({ equals: param });
      }
      if (
        scalar.nullable &&
        isPlainRecord(inputValue) &&
        !Array.isArray(inputValue)
      ) {
        if (canCompare && isFieldRef(inputValue))
          return validateSchema(getSchemas().scalars[key]!.filter, inputValue);
        if (canCompare && isSql(inputValue)) return ok({ equals: inputValue });
        const keys: string[] = [];
        for (const k in inputValue) keys.push(k);
        if (keys.length === 1 && keys[0] === "not") {
          const notVal = inputValue.not;
          return notVal === null
            ? ok({ not: { equals: null } })
            : validateSchema(getSchemas().scalars[key]!.filter, {
                not: notVal,
              });
        }
        const copy: Record<string, unknown> = Object.create(
          Object.getPrototypeOf(inputValue)
        );
        for (const k of keys) {
          Object.defineProperty(
            copy,
            k,
            k === "strings"
              ? { enumerable: true, value: undefined }
              : { enumerable: true, get: () => inputValue[k] }
          );
        }
        return validateSchema(getSchemas().scalars[key]!.filter, copy);
      }
    }
    return validateSchema(getSchemas().scalars[key]!.filter, inputValue);
  };

  const validateObject = (value: unknown): ValidationResult<unknown> => {
    if (!isRecord(value)) return validateSchema(getSchemas().core.where, value);
    const keys: string[] = [];
    for (const key in value) keys.push(key);
    const output: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const isScalar = Object.hasOwn(scalars, key);
      const isRel = !isScalar && Object.hasOwn(relations, key);
      const isLogical =
        !(isScalar || isRel) &&
        (key === "AND" || key === "OR" || key === "NOT");
      if (!(isScalar || isRel || isLogical)) {
        return { issues: [{ message: `Unknown key: ${key}`, path: [key] }] };
      }
      const inputValue = value[key];
      if (inputValue === undefined) continue;
      const res = isScalar
        ? admitScalar(key, inputValue)
        : isLogical
          ? admitLogical(key, inputValue)
          : validateSchema(
              (getSchemas().relations[key] ?? getSchemas().polymorphic[key])!
                .filter,
              inputValue
            );
      if (res.issues) {
        for (let j = i + 1; j < keys.length; j++) {
          const later = keys[j]!;
          if (!isKnownWhereKey(scalars, relations, later)) {
            return {
              issues: [{ message: `Unknown key: ${later}`, path: [later] }],
            };
          }
        }
        return { issues: issuesUnder(key, res.issues) };
      }
      output[key] = res.value;
    }
    return ok(output);
  };

  const walk = (node: unknown): ValidationResult<unknown> =>
    admitConditionNode(model, node, validateObject);

  const value = (word: unknown): object | undefined =>
    word instanceof PredicateWord ? word.value?.(at) : undefined;
  const filter = (word: object): FilterWord | undefined =>
    word instanceof PredicateWord ? word.filter?.(at) : undefined;
  return admittingDomainPredicate(
    { value, filter },
    () => runInOperandScope(model, () => walk(predicate)),
    seen
  );
}

/** Whether every scalar of the schema reads its value with the engine's own schema. */
export function nativeSchema(schema: Schema): boolean {
  for (const name of Object.keys(schema)) {
    const scalars = schema[name]!["~"].state.scalars;
    for (const field in scalars)
      if (scalars[field]!["~"].state.schema !== undefined) return false;
  }
  return true;
}

/** A filter list as one `where`. */
const filterOf = (items: readonly unknown[]): unknown =>
  items.length < 2 ? items[0] : { AND: items };

/**
 * One extension's rule layer with every predicate admitted once, its tests
 * of an argument folded per call. Admitted once per schema registry, where
 * the schema's scalars admit with the engine's own schemas.
 */
export function admitLayer(
  layer: RuleLayer,
  schema: Schema,
  extension: string,
  given?: SchemaRegistryLookup<Schema>
): AdmittedLayer {
  const registry = given ?? createSchemaRegistry(schema);
  // Refusals are `ClientInitializationError`s naming the extension, the
  // model, the predicate's place in the rule and the path inside it.
  const refuse = (name: string, place: string, reason: string): never => {
    throw new ClientInitializationError(
      `Extension "${extension}" rule.${place}: ${reason}.`,
      { meta: { extension, model: name } }
    );
  };
  /**
   * Shared sub-predicates are walked and parsed once per set of predicates
   * whose references are told apart: a reused parse makes no parameter, so
   * it records nothing.
   */
  const parsed = new Map<string, AdmittedFilters>();
  const admit = (
    name: string,
    place: string,
    predicate: unknown,
    references: References,
    of = ""
  ): Input => {
    const model = schema[name]!;
    const seen = memo(parsed, of, () => new WeakMap());
    const at: Admitting = { references, schema, registry };
    const result = admitModelWhere(model, predicate, registry, at, seen);
    admitting.reads ??= at.reads;
    if (result.issues) {
      const [issue] = result.issues;
      return refuse(
        name,
        place,
        `at "${issue!.path?.map(String).join(".") || "root"}": ${issue!.message}`
      );
    }
    // The model's where schema (or the scalar fast path) admitted the predicate: an Input.
    return result.value as Input;
  };
  const admitting: Admission = { schema, admit, refuse };
  const references: References = new Set();
  const models: Record<string, Filters> = {};
  /** One model's filters, each purpose's admitted. */
  const filtersOf: FiltersOf = (name, lists, read, of) => {
    const out: { root?: Input; related?: Input } = {};
    for (const purpose of ["root", "related"] as const) {
      const predicate = filterOf(lists[purpose] ?? []);
      if (predicate !== undefined)
        out[purpose] = admit(name, `${name}.${purpose}`, predicate, read, of);
    }
    return out;
  };
  for (const name of new Set([
    ...Object.keys(layer.root),
    ...Object.keys(layer.related),
  ]))
    models[name] = filtersOf(
      name,
      { root: layer.root[name], related: layer.related[name] },
      references,
      ""
    );
  const { host } = layer;
  const rules = host?.admit(admitting, layer, filtersOf, references) ?? {};
  const confine = layer.confine
    ? layer.brings!.confines!.admit(admitting, layer.confine, references)
    : undefined;
  const reads = layer.reads ?? admitting.reads;
  const out: AdmittedLayer = {
    extension,
    models,
    rules,
    ...(host && { host }),
    ...(reads && { reads }),
    ...(layer.brings && { brings: layer.brings }),
    ...(confine && { confine }),
    references: [...references],
  };
  return out;
}
