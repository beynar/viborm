# Schema Scalars - Scalar Type Definitions

**Location:** `src/schema/scalars/`  
**Parent:** Schema Layer (see [../AGENTS.md](../AGENTS.md))

## Purpose

Defines all database scalar types using the State generic pattern with chainable configuration API.

## Why This Layer Exists

Scalars are the primitive/value kind of model field. They need to carry their configuration through a fluent API while preserving type information:

```typescript
s.string()           // StringScalar<{type: "string"}>
  .nullable()        // StringScalar<{type: "string", nullable: true}>
  .default("hello")  // StringScalar<{type: "string", nullable: true, default: "hello"}>
```

Each method returns a NEW instance with updated State generic. This enables TypeScript to track configuration changes at compile time, giving fully-typed queries without code generation.

---

## Entry Points

| File | Purpose | Update When |
|------|---------|-------------|
| `base.ts` | `Scalar` union type | **Adding new scalar type!** |
| `common.ts` | ScalarState, UpdateState helpers, the shared modifier chain (Rule 5) | Rarely |
| `{type}/scalar.ts` | Scalar class implementation | Adding methods to scalar |

---

## What Lives Here

This package contains scalar implementations only. It does not contain relation
fields, model-level field-key helpers, relation `.fields()` logic, or query
selection fields.

**Scalar Types (14 total):**
- **Text:** string
- **Numeric:** int, number, decimal, bigInt
- **Boolean:** boolean
- **Temporal:** dateTime, date, time
- **Complex:** json, enum, blob, vector, point

**Each scalar directory contains:**
- `scalar.ts` - Scalar class with State generic and chainable methods
- `index.ts` - Re-exports

---

## Core Rules

### Rule 1: State Generic Pattern
Every scalar carries configuration as a type parameter. TypeScript tracks state changes at compile time.

```typescript
class StringScalar<
  State extends ScalarState<"string">,
> extends keyedScalarChain<State> {
  private declare readonly state: State;
  // Typed here for this scalar's State; implemented once in the chain (Rule 5).
  declare readonly nullable: () => StringScalar<
    UpdateState<State, { readonly nullable: true /* … */ }>
  >;

  protected rebase(state: State) {
    return v.string({ nullable: state.nullable, array: state.array, schema: state.schema });
  }
}
```

**Why:** Enables type-safe queries without code generation. The State flows into validation registry schemas automatically.

`createDefaultState` returns the named `InitialScalarState` with exactly its
initial property types. Preserve that named type and its type-only public export:
exported recursive model graphs otherwise repeat anonymous scalar state
objects until TypeScript declaration emission hits TS7056. This is a compiler
representation of the existing factory state, not a second runtime state.

### Rule 2: Immutability
Every modifier returns a NEW instance. Never mutate `this.state`.

**Why:** TypeScript can't track mutations. If you write `this.state.nullable = true`, the type says `nullable: true` but might not match runtime.

### Rule 3: Base Schema in State
The schema layer owns base scalar schemas as part of scalar state. Operation schemas (`filter`, `create`, `update`) are built in `src/validation/scalars/` and composed by `SchemaRegistry`.

```typescript
get ["~"]() {
  return {
    state: this.state,
  };
}
```

**Why:** Base validation belongs to the scalar definition; operation validation needs model graph context from the registry.

### Rule 4: Validation Scalar Factory
Each scalar type has a matching validation scalar factory that derives operation schemas from scalar state:

```typescript
function buildStringSchema(state: ScalarState<"string">) {
  return {
    base: state.base,
    filter: buildStringFilter(state),
    create: buildStringCreate(state),
    update: buildStringUpdate(state),
  };
}
```

**Why:** Ensures consistency while keeping operation schemas out of the schema layer.

### Rule 5: One Chain, Concrete Types and Concrete Base Schemas
The modifiers every scalar shares (`nullable`, `array`, `default`, `schema`,
`map`, `id`, `unique`, the `["~"]` view) are implemented once, in the chain of
`common.ts` (`scalarChain`, `listScalarChain`, `keyedScalarChain`, and
`datetime/chain.ts` for `now` / `updatedAt`). What stays in each concrete
scalar is what this rule has always protected:

- **Its types.** The class declares every shared modifier for its own `State`
  (`declare readonly nullable: () => XScalar<UpdateState<State, …>>`), so
  autocompletion and inference are the concrete scalar's, never the chain's.
  The chain is not exported as a type a caller can name. `pnpm test:types` and
  the package type budgets (`tests/package/type-budgets.json`) hold this: a
  shared modifier typed anywhere else (an interface merged with the class, a
  class with no private member) costs a consumer's compiler about 700 types at
  50 models.
- **Its base schema.** `rebase(state)` builds the validation primitive that
  owns the scalar's value type. The chain decides WHEN a modifier rebuilds the
  base; only the concrete scalar says HOW.
- **Its own modifiers** (`increment`, `uuid`, `withoutTimezone`, `dimension`,
  `name`, …), which use `updateState` for their immutable merge.

A scalar whose modifiers do more than the shared rule (`enum`: types that
depend on its values; `decimal`: list-key refusals and a literal default
normalized again through the rebuilt base) keeps them as methods and hands the
shared part back with `super`, from the untyped chain variants. Such a class
states `out State` and writes its return types so that a precise scalar is one
of the wide kind member by member: inferred return types used to hide that the
comparison held only through TypeScript's variance shortcut.

A modifier answers a scalar of the class that declares `rebase`, built from the
state the modifier made, whatever the receiver is an instance of
(`tests/unit/scalars/subclassed-scalar.core.test.ts`).

Modifier behavior is tested through parameterized contracts
(`tests/unit/scalars/modifier-contracts.core.test.ts`). Do not move a type or
a base schema into the chain, and do not add a scalar-specific branch to it:
a rule one scalar needs alone belongs in that scalar.

Use `pnpm test:coverage:schema` for the memory-capped schema-subsystem report.
It gates statements, branches, functions, and lines at 100% and writes
`coverage/schema/index.html`. Scalars share that one schema denominator; there
is no separate scalar coverage command.

### Rule 6: Fixed Decimal Has One Descriptor

`s.decimal({ precision, scale })` is the only decimal factory. The structural
`DecimalDescriptor` shape belongs to
`src/validation/primitives/decimal-codec.ts`. The scalar validates hostile input
once, freezes one instance in `ScalarState.decimal`, and every modifier carries
that same object by reference. That instance is the field's sole precision and
scale source for validation, DDL, query lowering, results, lists, cache
identity, and migrations. Do not mint a parallel live descriptor owner or
restore a native-type or zero-argument decimal mode.

The scalar declares the public shape; `src/validation/primitives/decimal-codec.ts`
owns value conversion. A decimal list cannot be an ID, unique field, index or
compound-key member, foreign-key member, or relation identity member. Its
declaration owns `.id()`/`.unique()` refusal; L5 owns index/compound-key and FK
positions.

A literal decimal default is validated and normalized through the current full
field codec at the modifier boundary. That canonical output is the retained
state value and is trusted downstream; a later `.schema()` or arity change
revalidates it once against the newly declared field. Function defaults retain
their closure and validate once per invocation.

### Rule 7: Identifiers Are Generated Here, Represented There

`s.string()` declares six identifier formats — `.uuid()`, `.uuidv7()`,
`.ulid()`, `.ksuid()`, `.nanoid(length?)`, `.cuid()` — plus `.id()`, which is a
KEY declaration that installs a ULID only when no format was declared.
Formats declare domains and require caller values unless `.id()` or explicit
`{ generate: true }` requests a default. `.id({ generate: false })` preserves a
natural key without generation, in either format/key order. The one declaration
in `ScalarState.autoGenerate` (`{ kind, prefix?, length?, generate? }`) derives
whether a closure is installed in `default`, marked through `generatorDefault`;
an explicit caller default wins. There is no second registry: a
`generate` kind IS the method name, which is why a new format costs the method,
the type union, and the reader's token table and nothing else.

`string/autogenerate.ts` owns what a GENERATOR adds — the clock it reads, the
one ULID sequence the process shares (built by the format's own
`createUlidGenerator`), the CUID2 port, and prefix application.
`@validation/primitives/id-formats` owns what a FORMAT is: widths, alphabets,
byte layouts, the reversible text/bytes conversions, and the one
`crypto.getRandomValues` acquisition. Do not re-derive a width or an alphabet
above that leaf, do not add a `Math.random()` path, and do not draw entropy at
import or declaration time — every generator is lazy so that loading VibORM and
describing a schema draw none.

Temporal `now` and `updatedAt` generators share their one wall-clock spelling
in `datetime/current.ts`. Scalar declarations install zero-argument closures
over that owner for create defaults; update admission invokes the same owner
for an omitted non-list `updatedAt` occurrence. A custom create default can
replace the create closure without replacing the field's `updatedAt` update
generator.

A NAMED format is also a DOMAIN, and `.id()` alone is not. Naming
`.uuid()`/`.ulid()`/… promises that every value of the field belongs to that
format, which is what lets VibORM admit those values, normalize their aliases
and store them compactly; `.id()` declares a key whose values stay whatever a
string column holds. `AutoGenerate.implicit` is the whole record of that
difference — written only by `.id()`, read only by `idDomainOfState`, and
restated by the schema document so a round trip cannot promote a key into a
domain.

| Question | Owner |
|---|---|
| Which format, prefix and length were declared | `ScalarState.autoGenerate` (`string/scalar.ts`) |
| Is that a DOMAIN, and which one | `string/id-domain.ts` — `idDomainOfState` |
| Which column and which physical form on a dialect | `string/id-domain.ts` — `idStorageOf` |
| Which strings belong to it, and their canonical spelling | `@validation/primitives/id-codec` |
| What a foreign key's domain is | `@schema/validation/id-domains` (L5, derived) |

`idStorageOf` is the ONE storage decision: the migration column type, the
adapter's read promise and the engine's parameter binding all derive from it, so
a column cannot be created as one thing and written as another. A native type
override is interpreted there too, and one the domain cannot live in is refused
at the gate (F013) rather than guessed at.

### Rule 8: GeoPoint Has One Fixed Declaration

`s.point()` takes no argument and exposes only `.nullable()`, `.default()`, and
`.map()`. Its scalar state carries the one `v.point()` value schema; it has no
native type, array, ID, unique, custom-schema, or configurable-SRID mode.
Definition validation owns compound key, foreign-key, and spatial-index roles.
All value normalization stays in the validation GeoPoint codec, not the scalar.

### Rule 9: A Native Type Is One Declaration, Resolved Per Dialect

A scalar factory's native-type argument is either the tagged shorthand
(`PG.STRING.CITEXT`, one dialect) or a map by dialect
(`{ pg?, mysql?, sqlite?, bigquery? }`). BigQuery's document catalog admits
civil `DATETIME` for scalar and list reads. Only the three writable dialects
define compact identifier storage. `native-admission.ts` `admitNativeType` is the
factory boundary: the shorthand is stored AS GIVEN (its open historical
contract, custom TypeScript spellings and extra keys included, is not
tightened) once its `db` is a known dialect and its `type` a string —
exactly what every reader relies on — and a dialect key beside its `db` is
refused; a map is held to its whole contract
there — exact keys, at least one, each an own entry of its own key's dialect
with a string `type` — and stored as a frozen snapshot. Coded maps admit custom
types like tagged shorthand; untrusted schema documents remain catalog-closed.
The class keeps
the declaration in `_nativeType`, outside `State`, and every modifier carries
it by identity.

`native-types.ts` `nativeTypeFor(declaration, dialect)` is the ONE bound-dialect
resolver. Every physical reader — the `mapScalarType` methods, `idStorageOf`,
`sqliteDateTimePhysicalForm`, the adapters' `idRepresentation` /
`dateTimeRepresentation` / `literals.dateTime`, and the L5 storage rules (F013,
FK012, the SQLite DateTime FK form), which ask every dialect because none is
bound yet — asks it; none of them inspects the declaration's form. Only the
schema-document serializer reads the form (`isTaggedNativeType`), to restate
the declaration as it was written. The query engine threads the declaration
to the adapter and never picks a dialect. The type half is
`NativeTypeArgument<Db, Given>` with `Given` bounded by `ExactNativeTypeMap`:
the shorthand's open shape (`Db` exists only so a tagged value counts as
matched and never reaches `Given`), or a naked `Given` that must be a map —
every key a dialect, each entry its own dialect's, at least one key — refused
structurally, fresh and non-fresh. Never constrain `Given` to the weak
`NativeTypeMap` (TypeScript falls back to it and admits any object held in a
variable) and never wrap it as `Given & NoInfer<…>` (a union argument is then
inferred from one member); `tests/types/scalars/native-type-map.core.types.ts`
pins both. Parameterized constants return `DialectNativeType<D>` so a
wrong-dialect entry cannot type-check.

---

## Anti-Patterns

### Mutating This.state
Modifying `this.state.nullable = true` instead of returning new instance. Breaks immutability contract and type tracking.

### Operation Schemas in Scalar Classes
Building `filter`, `create`, or `update` schemas inside scalar classes. Operation schemas belong in `src/validation/scalars/` and are accessed through `SchemaRegistry`.

### Eager Schema Construction
Building operation schemas during scalar construction. Let `SchemaRegistry` construct and cache them when the ORM needs validation.

### Forgetting UpdateState Helper
Manually constructing new state type. Use `UpdateState<State, {nullable: true}>` for correct type transformation.

### Non-Chainable Methods
Methods that don't return `this` type or new instance. Breaks the fluent API that users expect.

---

## Adding New Scalar Type

1. **Create directory** `scalars/{type}/`

2. **Create `scalar.ts`** with State generic, on the chain that fits
   (`scalarChain`; `listScalarChain` if it can be a list; `keyedScalarChain`
   if it can also be a key and carry a custom schema):
   ```typescript
   export class MyScalar<
     State extends ScalarState<"mytype">,
   > extends listScalarChain<State> {
     private declare readonly state: State;
     // One `declare readonly` per shared modifier, typed for this State.
     protected rebase(state: State) {
       return v.mytype({ nullable: state.nullable, array: state.array });
     }
     // Modifiers of its own return new instances through updateState.
   }
   ```

3. **Create validation scalar support** in `src/validation/scalars/{type}.ts`:
   ```typescript
   export function buildMyScalarSchema(state: ScalarState<"mytype">) {
     return { base, filter, create, update };
   }
   ```

4. **Update `ScalarType` and `Scalar` union** in `common.ts` and `base.ts` (CRITICAL!):
   ```typescript
   export type Scalar = StringScalar<any> | IntScalar<any> | MyScalar<any>;
   ```

5. **Add to `s` builder** in `src/schema/index.ts`

6. **Add tests** in `tests/unit/scalars/{type}-scalar-schemas.core.test.ts`

---

## Invisible Knowledge

### Why `["~"]` instead of a normal property
The tilde symbol visually indicates "internal API". It's a valid property name but unusual enough that users won't accidentally access it. We tried `_internal` but it appeared in autocomplete too prominently.

### Why scalar state stores `base`
`base` is the scalar value contract and belongs to the scalar definition. Query-specific wrappers such as `filter`, `create`, and `update` depend on operation context and live in the validation registry.

### Why UpdateState uses intersection
```typescript
type UpdateState<S, U> = Omit<S, keyof U> & U;
```
This ensures new properties override old ones correctly. Simple `S & U` would create impossible types when properties conflict.

---

## Related Layers

| Layer | Relationship |
|-------|--------------|
| **Model** (`../model/`) | Uses scalar definitions as value fields in models |
| **Validation** ([validation/AGENTS.md](../../validation/AGENTS.md)) | Provides v.* primitives and scalar operation schemas |
