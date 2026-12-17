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
import type { ModelState } from "@schema/model";
import { isPlainRecord } from "@schema/relation/terminal";
import { createSchemaRegistry } from "@validation/builder";
import { validateSchema } from "@validation/primitives/helpers";
import {
  type AdmittedFilters,
  admitNodes,
  admittingDomainPredicate,
  type FilterWord,
} from "@validation/primitives/parameter";
import type { SchemaRegistryLookup } from "@validation/types";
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

/** Plain non-array object record. */
const isPlainObj = (value: unknown): value is Record<string, unknown> =>
  isPlainRecord(value) && !Array.isArray(value);

/** Own enumerable data property consistent with ordinary property access. */
const ownData = (obj: object, key: PropertyKey) => {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return desc?.enumerable &&
    desc.get === undefined &&
    Object.is(Reflect.get(obj, key), desc.value)
    ? desc
    : undefined;
};

/**
 * Admit a simple scalar-only predicate directly without materializing the
 * model's full `where` schema, producing the exact normalized `Input` shape
 * (`{ field: { equals } }`, `{ field: { not: { equals: null } } }`, `AND`,
 * `when`/`unless`). Checks accessors before reading any value or calling
 * `filter`, evaluates conditions in schema traversal order, and memoizes
 * shared sub-predicates so DAGs remain O(unique nodes) with preserved
 * reference identity.
 */
function admitFast(
  state: ModelState,
  root: object,
  at: Admitting,
  vals: object[],
  conds: object[],
  byModel: WeakMap<object, { readonly value?: unknown }> | undefined,
  built: Map<object, unknown>
): unknown {
  const { scalars, relations } = state;
  const hasField = (name: string) =>
    Object.hasOwn(scalars, name) || Object.hasOwn(relations, name);
  const visiting = new Set<object>();

  const walk = (node: unknown): unknown => {
    if (typeof node !== "object" || node === null) return undefined;
    const hit = byModel?.get(node)?.value ?? built.get(node);
    if (hit !== undefined) return hit;
    if (visiting.has(node)) return undefined;
    visiting.add(node);
    let out: unknown;
    if (node instanceof PredicateWord) {
      const { kind, test } = node;
      if (
        (kind !== "when" && kind !== "unless") ||
        hasField("OR") ||
        (kind === "when" && hasField("NOT")) ||
        (isPlainRecord(test) &&
          Reflect.ownKeys(test).some((k) => !ownData(test, k)))
      )
        return undefined;
      const word = node.filter!(at);
      if ("message" in word) return undefined;
      const [condition] = word.nodes;
      conds.push(condition!);
      const inner = walk(node.then);
      if (inner === undefined) return undefined;
      out = { OR: [kind === "when" ? { NOT: condition } : condition, inner] };
    } else if (isPlainObj(node)) {
      const record: Record<string, unknown> = {};
      for (const key of Object.keys(node)) {
        const desc = ownData(node, key);
        if (!desc) return undefined;
        const val = desc.value;
        if (Object.hasOwn(scalars, key)) {
          const scalar = scalars[key]!["~"].state;
          const { type } = scalar;
          if (scalar.schema !== undefined || scalar.array || type === "json")
            return undefined;
          if (val === null) {
            if (!scalar.nullable) return undefined;
            record[key] = { equals: null };
          } else if (val instanceof PredicateWord && val.stamp !== undefined) {
            if (type === "blob" || type === "vector" || type === "point")
              return undefined;
            const param = val.value!(at);
            vals.push(param);
            record[key] = { equals: param };
          } else if (scalar.nullable && isPlainObj(val)) {
            const keys = Reflect.ownKeys(val);
            if (
              keys.length !== 1 ||
              keys[0] !== "not" ||
              ownData(val, "not")?.value !== null
            )
              return undefined;
            record[key] = { not: { equals: null } };
          } else {
            return undefined;
          }
          continue;
        }
        if (
          key !== "AND" ||
          Object.hasOwn(relations, "AND") ||
          !Array.isArray(val)
        )
          return undefined;
        const items: unknown[] = [];
        for (let i = 0; i < val.length; i++) {
          const itemDesc = ownData(val, i);
          const item = itemDesc && walk(itemDesc.value);
          if (item === undefined) return undefined;
          items.push(item);
        }
        record.AND = items;
      }
      out = record;
    } else {
      return undefined;
    }
    visiting.delete(node);
    built.set(node, out);
    return out;
  };

  return walk(root);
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
    let byModel = seen.get(model);
    let admitted: unknown;
    if (typeof predicate === "object" && predicate !== null) {
      admitted = byModel?.get(predicate)?.value;
      if (admitted === undefined) {
        const probe: Admitting = { references: new Set(), schema, registry };
        const vals: object[] = [];
        const conds: object[] = [];
        const built = new Map<object, unknown>();
        admitted = admitFast(
          model["~"].state,
          predicate,
          probe,
          vals,
          conds,
          byModel,
          built
        );
        if (admitted !== undefined) {
          if (byModel === undefined) seen.set(model, (byModel = new WeakMap()));
          for (const [k, v] of built) byModel.set(k, { value: v });
          for (const ref of probe.references) references.add(ref);
          admitting.reads ??= probe.reads;
          admitNodes(vals, conds);
        }
      }
    }
    if (admitted === undefined) {
      const where = registry.getModelSchemas(model).core.where;
      const at: Admitting = { references, schema, registry };
      const value = (word: unknown): object | undefined =>
        word instanceof PredicateWord ? word.value?.(at) : undefined;
      const filter = (word: object): FilterWord | undefined =>
        word instanceof PredicateWord ? word.filter?.(at) : undefined;
      const result = admittingDomainPredicate(
        { value, filter },
        () => validateSchema(where, predicate),
        seen
      );
      admitting.reads ??= at.reads;
      if (result.issues) {
        const [issue] = result.issues;
        return refuse(
          name,
          place,
          `at "${issue!.path?.map(String).join(".") || "root"}": ${issue!.message}`
        );
      }
      admitted = result.value;
    }
    // The model's where schema (or the scalar fast path) admitted the predicate: an Input.
    return admitted as Input;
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
