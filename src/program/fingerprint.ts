/**
 * What a plan was made of, as hashes a build compares: the plan itself, the
 * models it touches, and the rules its client's extensions put on them.
 */

import type { ResolvedExtensionChain } from "@extensions/chain-state";
import { stableStringify } from "@extensions/key";
import type { EngineSchema } from "@query-engine/raptor3/shared/schema";
import { tableOf } from "@query-engine/raptor3/shared/terms";
import { isFieldRef } from "@schema/field-ref";
import { isJsonNullSentinel } from "@schema/json-null";
import { type AnyModel, Model, type ModelState } from "@schema/model";
import { isPlainRecord } from "@schema/relation/terminal";
import { isGeneratorDefault } from "@schema/scalars/common";
import { idDomainOf } from "@schema/validation/id-domains";
import { viewFacts } from "@schema/view/facts";
import { isSql } from "@sql";
import { bytesToHex } from "@validation/primitives/binary-shapes";
import { sha256 } from "@validation/primitives/sha256";
import { isDate, isUint8Array } from "@validation/value-guards";
import { JsonParameter } from "../sql/json-parameter";
import type { BoundSlot, PlanBody } from "./types";

/** The SHA-256 of `facts` as canonical JSON, in lowercase hexadecimal. */
export const hashOf = (facts: unknown): string =>
  bytesToHex(sha256(new TextEncoder().encode(stableStringify(facts))));

/** What {@link stableStringify} tells from its look-alikes by itself. */
const isKeyed = (value: object): boolean =>
  isDate(value) ||
  isUint8Array(value) ||
  (isSql(value) && typeof value.toStatement === "function") ||
  isFieldRef(value) ||
  isJsonNullSentinel(value) ||
  value instanceof JsonParameter;

/**
 * `value` as what {@link stableStringify} takes: a model by its name, a
 * function by its text, and an instance by its class and what it holds.
 */
export function asData(value: unknown): unknown {
  if (typeof value === "function") return { $fn: String(value) };
  if (typeof value !== "object" || value === null || isKeyed(value))
    return value;
  if (value instanceof Model) return value["~"].names.ts;
  if (Array.isArray(value)) return value.map(asData);
  if (value instanceof Map) return { $map: asData([...value]) };
  if (value instanceof Set) return { $set: asData([...value]) };
  const held = mapped(value as Record<string, unknown>, asData);
  return isPlainRecord(value)
    ? held
    : { $class: value.constructor.name, ...held };
}

/** `record`, each of its values as `of` answers it. */
const mapped = <T>(
  record: Readonly<Record<string, T>>,
  of: (value: T, key: string) => unknown
) =>
  Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, of(value, key)])
  );

/** The fields of each compound key, by its name. */
const keysIn = (compound: ModelState["compoundId"]) =>
  compound && mapped(compound, ({ entries }) => Object.keys(entries));

/** What the SQL of a program, and how it binds and reads, may take from `model`. */
function factsOf(schema: EngineSchema, model: AnyModel) {
  const {
    scalars,
    relations,
    compoundId,
    compoundUniques,
    indexes,
    omit,
  }: ModelState = model["~"].state;
  const view = viewFacts(model);
  return {
    table: tableOf(model),
    // What else a view says of itself follows from these.
    view: view && {
      source: view.source,
      query: view.query,
      materialized: view.materialized,
      refresh: view.refresh,
    },
    scalars: mapped(scalars, (scalar, field) => {
      const { base: _, schema: _schema, ...facts } = scalar["~"].state;
      return {
        ...facts,
        // A generator is what `autoGenerate` says of it.
        default: isGeneratorDefault(facts.default) ? undefined : facts.default,
        native: scalar["~"].nativeType,
        enumValues: "enumValues" in scalar && scalar.enumValues,
        // A foreign key takes the domain of the key it references.
        id: idDomainOf(model, field, schema.index),
      };
    }),
    compoundId: keysIn(compoundId),
    compoundUniques: keysIn(compoundUniques),
    indexes,
    omit,
    // Those it has: a view states relations its own columns cannot follow.
    relations: [...schema.index.get(model)!.keys()].sort().map((field) => {
      const { target } = relations[field]!["~"].state;
      const variants =
        target.kind === "variants"
          ? Object.keys(target.entries).sort()
          : [undefined];
      return [
        field,
        variants.map((variant) => {
          const { scope: _, ...edge } = schema.membership(
            model,
            field,
            variant
          );
          return edge;
        }),
      ];
    }),
  };
}

/** The hash of the models `touched`, by their names. */
export const schemaHash = (
  schema: EngineSchema,
  touched: readonly string[]
): string =>
  hashOf(
    asData(touched.map((name) => [name, factsOf(schema, schema.schema[name]!)]))
  );

/** What one layer of rules says of the model `name`. */
function ruleOf(
  chain: ResolvedExtensionChain,
  {
    extension,
    models,
    confine,
    rules,
  }: NonNullable<ResolvedExtensionChain["rules"]>[number],
  name: string
) {
  const rule = rules[name];
  const entry = typeof rule === "function" ? rule(chain, extension) : rule;
  if (!entry) return [models[name], confine?.[name]];
  // What judges is the library's own, and what is referenced its predicates say.
  const { judge: _, references: _references, cycles, ...facts } = entry;
  return [models[name], confine?.[name], facts, cycles?.resolve()];
}

/** The hash of what the extensions of `chain` say of the models `touched`. */
export const rulesHash = (
  chain: ResolvedExtensionChain | undefined,
  touched: readonly string[],
  scopes: PlanBody["scopes"],
  /** What the rules read of the server. */
  bound: readonly BoundSlot[]
): string =>
  hashOf(
    asData(
      chain && {
        names: chain.extensions.map(({ name }) => name),
        args: chain.args?.all.map(
          ({ admit: _, schema: _schema, bind: _bind, ...facts }) => facts
        ),
        scopes,
        bound,
        models: touched.map((name) => [
          name,
          chain.rules?.map((layer) => ruleOf(chain, layer, name)),
          chain.kept?.get(name),
          chain.defaultData?.[name],
          chain.defaultOrder?.[name],
          chain.omit?.config[name],
        ]),
      }
    )
  );
