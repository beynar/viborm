/**
 * What a plan was made of, as hashes a build compares: the plan itself, the
 * models it touches, and the rules its client's extensions put on them.
 */
import { bytesToHex } from "@adapters/shared/array-literal";
import type { ResolvedExtensionChain } from "@extensions/chain-state";
import { stableStringify } from "@extensions/key";
import type { EngineSchema } from "@query-engine/raptor3/shared/schema";
import { tableOf } from "@query-engine/raptor3/shared/terms";
import { type AnyModel, Model, type ModelState } from "@schema/model";
import { isGeneratorDefault } from "@schema/scalars/common";
import { idDomainOf } from "@schema/validation/id-domains";
import { viewFacts } from "@schema/view/facts";
import { sha256 } from "@validation/primitives/sha256";
import { rewrite } from "./token";
import type { CompiledPlan } from "./types";

/** The SHA-256 of `facts` as canonical JSON, in lowercase hexadecimal. */
export const hashOf = (facts: unknown): string =>
  bytesToHex(sha256(new TextEncoder().encode(stableStringify(facts))));

/** `facts`, each model in them by its name and each function by its text. */
const asData = (facts: unknown): unknown =>
  rewrite(facts, (member) => {
    if (member instanceof Model) return member["~"].names.ts;
    return typeof member === "function" ? { function: String(member) } : member;
  });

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
    view:
      view &&
      asData({
        source: view.source,
        query: view.query,
        materialized: view.materialized,
        refresh: view.refresh,
      }),
    scalars: mapped(scalars, (scalar, field) => {
      const { base: _, schema: _schema, ...facts } = scalar["~"].state;
      return {
        ...facts,
        // A generator is what `autoGenerate` says of it.
        default: isGeneratorDefault(facts.default)
          ? undefined
          : asData(facts.default),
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
    relations: mapped(relations, (relation, field) => {
      const { target } = relation["~"].state;
      const variants =
        target.kind === "variants"
          ? Object.keys(target.entries).sort()
          : [undefined];
      return variants.map((variant) => {
        const { scope: _, ...edge } = schema.membership(model, field, variant);
        return asData(edge);
      });
    }),
  };
}

/** The hash of the models `touched`, by their names. */
export const schemaHash = (
  schema: EngineSchema,
  touched: readonly string[]
): string =>
  hashOf(touched.map((name) => [name, factsOf(schema, schema.schema[name]!)]));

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
  return [
    models[name],
    confine?.[name],
    mapped(facts, (fact) =>
      fact instanceof Map ? Object.fromEntries(fact) : fact
    ),
    cycles?.resolve(),
  ];
}

/** The hash of what the extensions of `chain` say of the models `touched`. */
export const rulesHash = (
  chain: ResolvedExtensionChain | undefined,
  touched: readonly string[],
  scopes: CompiledPlan["scopes"]
): string =>
  hashOf(
    chain && {
      names: chain.extensions.map(({ name }) => name),
      args: chain.args?.all.map(
        ({ admit: _, schema: _schema, bind: _bind, ...facts }) => facts
      ),
      scopes,
      models: touched.map((name) => [
        name,
        chain.rules?.map((layer) => ruleOf(chain, layer, name)),
        chain.kept?.get(name),
        chain.defaultData?.[name],
        chain.defaultOrder?.[name],
        chain.omit?.config[name],
      ]),
    }
  );
