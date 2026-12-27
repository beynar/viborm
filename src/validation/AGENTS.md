# Validation - Primitives and Operation Schemas

**Location:** `src/validation/`  
**Layer:** L1 + L3 - Validation foundation and operation schemas (see [root AGENTS.md](../../AGENTS.md))

> **One provenance citation in this layer names a V1 file that no longer exists.**
> The pattern retirement (Arnaud's decision D-15) deleted `query-engine/builders/`
> whole. `scalars/negatable-filter.ts:12` carries an editor link,
> `{@link file://../../query-engine/builders/where-builder.ts}`, which now resolves
> to nothing: it records that V1's SQL builder recursed through `not` without a cap,
> so read it in git history (`e8114ed9`), not on disk.
> (`relations/order-by.ts:75` also names a deleted builder, but that docblock was
> restated in place by the same unit and reads as history already.)

## Purpose

Provides Standard Schema V1-compliant validation primitives (`v.*`) and builds all ORM operation schemas through `SchemaRegistry`.

This layer owns:
- primitive schemas (`v.string`, `v.object`, `v.union`, ...)
- scalar operation schemas (`filter`, `create`, `update`)
- relation operation schemas (`filter`, `create`, `update`, select/include)
- model core schemas (`where`, `create`, `update`, select/include, orderBy)
- operation args schemas (`findMany`, `create`, `upsert`, ...)

Terminology follows the schema layer: a model **field** is the umbrella member
and can be either a **scalar** field or a **relation** field. Use scalar/relation
when discussing operation schema factories for one concrete kind; use field for
model keys, selection fields, FK fields, and mixed scalar+relation operation
inputs.

## Why This Layer Exists

VibORM needed a validation system that:
1. **Carries type information** - for compile-time inference
2. **Is interoperable** - works with Zod, Valibot, ArkType via Standard Schema
3. **Is fast** - both at runtime and for type checking
4. **Has full model graph context** - required for nested relation inputs

The `v.*` primitives solve interop, inference, and runtime validation. `SchemaRegistry` composes those primitives with schema scalar/relation state so query validation has enough context to handle nested creates, includes, and relation filters.

---

## Entry Points

| File | Purpose | Modify When |
|------|---------|-------------|
| `types.ts` | VibSchema, InferInput/Output, SchemaRegistry contract | Rarely |
| `primitives/` | Standard Schema V1 primitives (`v.*`) | Adding a primitive |
| `scalars/` | Scalar-state to scalar operation schemas | Adding scalar operation behavior |
| `scalars/family.ts` | The shapes more than one scalar kind shares, and the interned pay-per-use tail | Changing a shape several kinds have |
| `scalars/intern.ts` | The scalar intern KEY (flag bits, identifier domain) and the cache factory | Changing what makes two fields the same shape |
| `scalars/negatable-filter.ts` | The recursive `not` wrapper every scalar filter carries | Changing how `not` nests |
| `relations/` | Relation operation schemas with target-model thunks | Changing nested relation inputs |
| `relations/nested-data-projection.ts` | Which target schema a nested payload writes into, per edge | Changing what a nesting context omits |
| `relations/to-one-mutation-schema.ts` | The to-one composition lattice and its `exactlyOne` mode | Changing accepted operation combinations |
| `model/core/` | where/create/update/select/include/orderBy schemas | Changing model-level query inputs |
| `model/args/` | Complete operation arg schemas | Adding/changing ORM operations |
| `builder.ts` | `SchemaRegistry` cache and schema graph builder | Registry contract or lifecycle changes |
| `value-guards.ts` | Shared representation guards for unknown boundary values | Reusing an identical cross-layer narrowing rule |
| `index.ts` | Public validation exports | Export surface changes |

---

## Core Concepts

### Branded Type Inference

VibORM uses a string literal key for type branding:

```typescript
interface VibSchema<TInput, TOutput> {
  [" vibInferred"]: [TInput, TOutput];  // ← Branded carrier
}

type InferInput<S> = S[" vibInferred"][0];
type InferOutput<S> = S[" vibInferred"][1];
```

**Why string literal, not Symbol:** Unique symbols don't work for type inference across module boundaries. The space prefix prevents collision with real properties.

### Set-Theory Validator Optimization

VibORM pre-computes 8 validators based on bit flags:

```typescript
// Flags: nullable=4, optional=2, array=1
const index = (nullable ? 4 : 0) | (optional ? 2 : 0) | (array ? 1 : 0);
const validator = validators[index];  // O(1) lookup
```

**Why 8 validators:** Instead of runtime `if (nullable) ... if (optional) ...` branching, we pre-compute all combinations. This matters when validating thousands of records.

### Standard Schema V1 Compliance

Every VibSchema implements the standard interface:

```typescript
schema["~standard"] = {
  version: 1,
  vendor: "viborm",
  validate: (value) => ({ value } | { issues: [...] }),
}
```

**Why comply:** Interoperability with other validation libraries. Users can mix VibORM with Zod schemas if needed.

### SchemaRegistry

`SchemaRegistry` is created once per client and caches model schemas by `Model` object:

```typescript
const registry = createSchemaRegistry(schema);
const userCreate = registry.getModelSchemas(user).args.create;
```

**Why:** operation schemas need full model graph context. A relation schema must know the source model, target model, and inverse FK fields to validate nested creates correctly.

### Pay-Per-Use Schema Materialization

Registry schemas stay lazy through the scalar-variant boundary. Reading a
scalar `filter` must not construct its `create` or `update` schema. Build the
four scalar records with `lazyScalarSchemas`; it uses shared accessor functions
and releases each factory after that variant resolves. General lazy records and
`v.lazy`/`v.lazyRef` also release a successful factory while retaining the
resolved value.

### One Family Per Shape, One Intern Cache Per Kind

`scalars/family.ts` owns every operation-schema shape that more than one scalar
kind has: the ordered comparison filter (`in`/`notIn`/`lt`/`lte`/`gt`/`gte` then
`equals`), the list filter (`has`/`hasEvery`/`hasSome`/`isEmpty` then `equals`),
the arithmetic and set-only update bags, the list update bag, and the interned
tail. A kind module names its member and list schemas and calls the family; it
spells a shape for itself only where its language really differs — boolean has
no order, blob, vector and point have no list arm, enum refuses ordering,
decimal and json speak their own, and string's ordered comparisons take the
FIELD schema, not the member schema, with its entry order appending `equals`
after the text predicates (the compact-identifier narrowing is a third, further
difference).

Two rules hold that ownership together.

**Entry ORDER is observable, so the families keep the `.extend()` sequencing.**
The object validator iterates entries in insertion order and returns the FIRST
issue, and `toJsonSchema` emits `properties` in that order. Today's order is an
artifact of a module-level operator bag with `equals` appended after it; a
rewrite that spells one canonical literal per kind would quietly reorder eight
of the fourteen kinds. `tests/unit/scalars/_scalar-shape-census.ts` records the
exact order of all twenty-four cases and is the pin.

**The intern caches are PER KIND, and that is a correctness rule, not a
detail.** `scalarInternKey` spells only the flag bits — nullable, array,
withTimezone, and a string's identifier domain — and carries no kind at all. One
cache shared across kinds would hand an `s.number()` field the validator built
for an `s.int()` field, and every shape assertion in the estate would still
pass, because the two trees are structurally identical and differ only in which
values they admit. `createScalarInterners()` mints a private pair per module;
`tests/unit/scalars/scalar-family.core.test.ts` is what refuses to share it.

**Update eligibility is decided ABOVE the intern caches.** A `.now()` creation
timestamp is insert-only (#47): `getScalarsSchemas` reads each model field's
effective generator once and gives an insert-only field a record whose `update`
is `undefined` (type half: `UpdateAdmission` in `scalars/index.ts`).
`fromObject(scalars, "update")` builds no entry for it, so `getScalarUpdate` —
the one reader every update surface extends, `core.update`, `scalarUpdate` and
each nested projection alike — refuses the key as `Unknown key` however it is
spelled, `undefined` included, while its `?: never` type entry refuses a held
payload too (an explicit `undefined` still type-checks — an optional key admits
it — which `tests/types/client/insert-only-timestamps.core.types.ts` pins). The kind's interned value validator is never consulted for such a
field, so two fields with the same flag bits cannot trade permission through
access order; do not move the rule into a kind builder, where the interner
would key it by flags alone
(`tests/unit/operation-schemas/update/insert-only-timestamps.core.test.ts`).

A non-list temporal `.updatedAt()` field is decided at that same boundary
(#54). Its field-local lazy shell wraps the interned update value without
mutating it: omitted update admission reads the shared temporal clock once,
then validates the generated value through the ordinary update schema so every
consumer receives the same `{ set: value }` language. Explicit values bypass
the clock. Keep `create`, `update`, and `filter` pay-per-use, and never put this
field-specific omission default into the kind-wide interner. Object validation
must propagate issues from missing-field defaults; a rejected generated value
must not disappear and fail later as a query error.

Each public operation owns its exact args language. In particular, `exist`
accepts only its optional `where` clause; it must not reuse `count`, whose
ordering, pagination, cursor, and selection clauses describe a larger query.

### Fixed-Decimal Value and Operation Boundary

`primitives/decimal-value.ts` owns the exact decimal VALUE: the `Decimal` class
over a signed `BigInt` coefficient and a scale, the accepted literal grammar,
canonicalization, and the one canonical rendering. It admits a `Decimal`, a
string, or a whole `bigint`; a JavaScript number is a double and is refused. It has
no statics and no configuration, its arithmetic state is private, and it imports
nothing. Its own immutable enumerable `value` is derived canonical text for
deep equality and clone transport; plain cloned records do not acquire the
private construction brand. Three seams are exported for the codec
beside it and for nothing else: the admission rule `admitDecimal`
(a string through the grammar, anything else through the brand), the
canonical-text reader `canonicalDecimalText` —
which IS the brand answer, because the module-private `owns` is the only thing
that can answer and it returns `undefined` for anything the constructor never
built — the two grammar-skipping decode seams `fromCanonical` and
`fromCoefficient`, and the text-level arithmetic the codec needs:
`domainRefusal` (the one owner of both descriptor sentences, read from the text
without allocating), `fitsDomain` (the same answer without its sentence, for the
decoders) and `toCoefficient`. `DECIMAL_INPUT_REFUSAL`,
the field boundary's sentence, goes to `primitives/decimal.ts` for the same
reason; the constructor's sentence adds the `bigint` member and shares the
rest. `src/index.ts` re-exports only the class.

`primitives/decimal-codec.ts` owns both the one structural `DecimalDescriptor`
shape and the one field-aware decimal codec: the two physical vocabularies,
the provider scalar/list decode grammars, widened sum decode, the two DDL
renderings, and the provider limit table. It moves no decimal point in a
string — the coefficient and fixed renderings are the value module's — and it
keeps `canonicalizeDecimal`, `canonicalizeMaterializedDecimal`, `toDecimal`
and `logicalToCoefficient` as the value module's functions under the names the
engine imports. Import it by direct path; do not
add a barrel cycle, another structural descriptor, or a second
cache/query/migration codec.

Its provider-domain table applies uniformly to scalar and list fields:
PostgreSQL admits precision through 1000; MySQL admits `precision <= 65`,
`scale <= 30`, and `precision + scale <= 65`; SQLite-family providers admit
`precision <= 18` and `precision + scale <= 18`. The client binding boundary
reads this table before provider I/O; no dialect invents a wider local domain.

`v.decimal()` emits canonical private text because operation identity, row keys,
cursors, and cache keys need value equality. A custom schema observes a
`Decimal` and may return a `Decimal`; the descriptor validates it last. The
value type's brand IS a construction witness, so this boundary asks whether the
value was BUILT rather than what it looks like: there is no representation to
snapshot, no forgery to refuse arm by arm, and no rendering ceiling, because the
accepted grammar admits no exponent and a canonical rendering is exactly as long
as the digits the caller allocated. The canonical text is read from the value's
private fields, never through its prototype. Public result materialization
happens later at the typed result leaf.

A literal decimal default crosses that complete field codec once at declaration
and is retained as trusted canonical output. The decimal create schema applies
that output through the existing optional wrapper; a list uses an internal
trusted factory that returns a fresh container. Operation validation and L5
schema validation do not re-enter the custom schema. A function default remains
untrusted and crosses the complete codec once after each invocation. Explicit
writes cross it once as ordinary input. Other scalar defaults retain the generic
default-validation path.

`primitives/datetime-values.ts` is the semantic owner of the one public
DateTime domain. It owns the real proleptic-Gregorian calendar predicate, the
`00` through `23` clock-hour predicate (minutes and seconds are `00` through
`59`), and the inclusive UTC instant bounds
`0000-01-01T00:00:00.000Z` through `9999-12-31T23:59:59.999Z`. Public ISO
timestamp input additionally admits `Z` or a signed offset through `±23:59`.
`iso.ts`, the query result boundary, and the numeric physical codec consume
these facts; do not reproduce their calendar, clock, or epoch-range rules.

`primitives/datetime-physical-codec.ts` owns SQLite DateTime text,
epoch-millisecond, and Julian-day conversion. Every admitted public instant is
a whole millisecond in the shared domain. Encoding to REAL is total across that
domain, and decoding rounds the Julian-day double to the nearest logical
millisecond before applying the shared bounds. A valid public write or literal
default is never refused merely because its Julian-day number is not an exact
binary representation. Raw values remain physical.

`scalars/decimal.ts` owns the exact-one scalar and list update unions. Empty,
multi-key, unknown, inherited, and explicit-undefined operation bags fail here.
The query engine trusts that decision and must not add a second precedence guard.

### GeoPoint and GeoArea boundaries

`primitives/geo-values.ts` is the import-free owner of the exact `GeoPoint`,
`GeoBounds`, `GeoPolygon`, and `GeoArea` value vocabulary and of the coordinate
domain constants the codecs, the JSON Schema projection, and the SQLite CHECK
read. The point and area codecs import and re-export those same types; do not
redeclare their record shapes at a consumer boundary. `geo-point-core.ts`
alone owns point interpretation, canonical meridians and zero, and states what
is wrong without raising it; `geo-point-codec.ts` turns that into the schema
language's issues, the row decoder into a refused result. `geo-area-codec.ts` alone
owns bounds, polygon shape (ordinary records; rings of at least three
vertices, holes included), conservative distance-cap bounds, and polygon
ADMISSION geometry: edges are great-circle arcs on the sphere, and a polygon
with no single meaning (a self-intersecting or zero-area ring, a hole not
strictly inside its outer ring or touching another) is refused there, after
the record walker has accepted its shape. So is a polygon outside one of the
codec's stated DOMAIN CHOICES, each with its reason in the codec's header:
the resolution `TOLERANCE` (1e-9 degrees, a margin for float rounding), the
near-antipodal edge `NEAREST_ANTIPODE` (0.01 degrees, where float rounding
of a written coordinate turns the edge's great circle), and the poles (a
vertex within `TOLERANCE` of one; a ring winding around a pole or running
over both). Add no refusal without such a reason; "invalid geometry" is not
one. It does not refuse a
valid polygon because a database computes it differently: predicate execution
is the provider's, and the providers' documented differences (PostGIS on the
sphere, MySQL on the ellipsoid, PostGIS reference points for rings spanning
all three coordinate planes) live in `docs/content/docs/schema/scalars/point.mdx`,
"How each database reads a polygon".

Point operation schemas expose only exact equality, recursive `not`,
`within: GeoArea`, numeric distance comparisons, and `_distance`. They consume
the codec outputs once; query builders do not revalidate them. Keep
`v.point({ array: true })` as validation composition only—there is no ORM point
list or generic geometry language.

### Nested Relation Data Projection

A nested payload never writes into the target model's own `core.create` /
`core.update`. It writes into the projection of those schemas the ENCLOSING relation
leaves for the caller, and which columns that removes depends on the edge: an
ordinary inverse owns the target's foreign-key SCALARS, a polymorphic inverse owns
the target's direct RELATION KEY. `relations/nested-data-projection.ts` is the one
place that difference is decided — create, update, createMany-data, the createMany
"satisfied membership" argument and both `upsert.update` contexts, at runtime and
at the type level together. One update-root exception is explicit data in that
projection: a to-many selected `upsert.update` may re-enter a polymorphic inverse's
direct relation key because selected-row continuity already owns the exact parent
target. Ordinary update/updateMany, the create arm, and every create-root surface
still omit that key.

Whether that membership can be CLEARED is NOT this module's fact. It is a schema
fact about storage, owned by `@schema/relation/clearability` (`slotMayBeEmpty` and
`membershipCanBeCleared`, the two facts that must stay two), and it is read only by
the update factories — the create surfaces have no removal verb to gate.

The four verb factories (`toOne`/`toMany` × `create`/`update`) consume the projection
without asking which edge they are on. A polymorphic inverse therefore has no verb
surface of its own; it is the same factory with a different projection. That holds
for every admitted inverse shape: the row-held ones (a plural `s.toMany`, a
singular non-owning `s.toOne`) and the collection ones (a plural `s.toMany` — a
fixed-variant junction view — and a singular non-owning `s.toOne` — a
member-junction to-one SLOT). `GetRelationSchemas`
dispatches on cardinality alone; there is no polymorphic inverse family, and the
removal verbs on the singular collection inverse hang on `slotMayBeEmpty` alone,
which `P021` makes true by construction rather than hoping a schema author wrote
`.optional()`.

Two invariants live here rather than in the factories:

- **Laziness is a non-termination hazard.** The projection reads the settled
  target off the resolved slot (schema-layer state, cheap) but returns THUNKS
  for every schema. Call it from
  inside a verb factory — each is reached through `v.lazy` — never from
  `getRelationSchemas`. Resolving a target model's schemas while the enclosing
  model's are still under construction never terminates for a self-referential
  relation, and the pin is `polymorphic.core.test.ts` "a target getter is settled
  ONCE, by the definition gate, and never again", which counts exactly ONE getter
  call — at registry construction — and none after `core.create` is read or
  validated through.
- **The create-root `upsert.update` asymmetry is data, not a decision.** An ordinary
  edge keeps the target's BARE `core.update` there because the engine absorbs an
  agreeing owned foreign key (E5-U2); a polymorphic membership has no spellable
  column to agree with and keeps the projection. The factory reads whichever the
  projection carries; flipping either direction is a defect.
- **The update-root selected `upsert.update` exception is equally data.** An
  ordinary inverse keeps its owned-FK omission. A polymorphic inverse exposes the
  target's full update only for this found arm; its selected-parent continuity is
  what makes the direct relation-key re-entry well-defined. Do not widen ordinary
  nested update or create-root upsert with it.

### To-One Composition Modes

`relations/to-one-mutation-schema.ts` owns which COMBINATIONS of active operations a
to-one payload may carry, at both levels, and publishes exactly two rules:

- `lattice` (default) — the accepted set: at most one intent, or one of the ordered
  vacate/supply/modify compositions, gated by the relation DIRECTION;
- `exactlyOne` — no empty payload and no composition. Used by the direct ROW-HELD
  polymorphic
  edge, whose payload writes one atomic `(type, id)` pair and whose engine resolver
  takes one intent per payload, so an empty payload names no target for a membership
  that may be required and two intents would silently drop one.

A direct polymorphic COLLECTION uses neither rule. Its bags are plain `v.object`s
(`relations/polymorphic/collection-mutation.ts`), deliberately not
`toOneMutationSchema`, because a collection is exactly the shape where several
verbs legitimately coexist — `disconnect` some, `create` others — and where an
empty bag is inert rather than malformed. Every verb is a UNION over the
configured public types with the discriminator carried INSIDE each item, so the
`type` literal correlates that item's `where` / `data` / `create` / `update` with
one variant's schemas. All eleven verbs take one item or an array and normalize to
a list.

Active means `value !== undefined && value !== false` in both modes, and the ACTIVE
LIST is built by iterating `Object.keys(entries)` — so the declaration order of every
entries record is baked into the refusal sentences. Do not reorder one.

---

## Core Rules

### Rule 1: String Literal for Branded Types
Use `" vibInferred"` (with space), NOT `Symbol()`. Symbols break cross-module inference.

### Rule 2: Synchronous Validation Only
Standard Schema V1 permits synchronous or asynchronous validators. VibORM
schemas deliberately implement only the synchronous form. Never use
async/await in their validate functions.

External Standard Schema implementations are untrusted at the registry or
composition boundary. Convert their thrown failures and promises there. A
validated VibORM schema is trusted downstream; do not add a second shape or
async check inside object, relation, or operation-schema consumers.

The one piece of state a parse reads beyond its schema and input follows from
this rule: the fields the caller's context provides (`parseProviding`,
`primitives/object.ts`). It is set for one synchronous parse and restored in
a `finally`, so it never outlives the parse, a throw, or a nested call. An
object whose `provides` option names a model counts such a required field as
given, and admits a key the context adds to it with the validator the context
gives: a create's `data` is provided under the model's name (a field a
default writes), a `select` or `include` under `$` and that name (a projection
key such as `$access`, which a chain's `facts` declares), so a projection key
is never admitted in data. Validation learns field names by model, never who
provides them, and the added key keeps the place the caller wrote it.

### Rule 3: Generic Primitives Only
No domain-specific logic here. `v.email()` or `v.url()` belong in the scalar layer, not validation.

### Rule 4: Immutable Schemas
Schemas are immutable after creation. No methods that modify the schema in place.

A schema that WRAPS another schema builds its validator **inside its factory**,
before the wrapper object exists, and composes it into a fresh `~standard`
literal. Never construct the inner schema and then redefine a property on it.
The reason is capture, not style: `v.union` reads each option's
`~standard.validate` AT CONSTRUCTION (`primitives/union.ts`) and holds that
function reference for the life of the union. A validator patched onto a schema
after that schema was handed to a union is a validator the union still has the
un-patched version of — the wrapper's extra rule silently does not run on that
path, and nothing about the wrapper looks wrong. Assume any composer may capture;
only building in the factory makes the question moot.

A wrapper's JSON-Schema converter **delegates to the schema it wraps** rather
than rebuilding one. Reach it through a getter so it stays lazy: rebuilding it
eagerly walks a self-referential relation graph at construction time, which is
what the pay-per-use boundary above exists to avoid. If the wrapper's own rule
is not expressible in JSON Schema, say so at the getter — a converter that
silently drops a rule is worse than one that documents the gap.

### Rule 5: Operation Schemas Need Registry Context
Do not rebuild operation schemas inside scalar definitions, relation definitions, or models. Use `SchemaRegistry` so relation thunks and inverse FK omission are resolved from the full schema graph.

### Rule 6: One Owner for Shared Representation Guards
`value-guards.ts` owns shared identity predicates: `isRecord`, `isString`,
`isFunction`, `isNumber`, `isBoolean`, `isBigInt`, `isPlainRecord`, `isDate`,
and `isUint8Array`. The last two are realm-independent: `isDate` proves `[[DateValue]]` for
every object through `Date.prototype.getTime`; `isUint8Array` uses its local
`%TypedArray%` tag accessor as the sole slot proof. Foreign-realm natives
therefore pass, while prototype impostors, proxies, and `Symbol.toStringTag`
spoofs fail without a caller-controlled prototype walk.
Consumers of an admitted Date use the corresponding `Date.prototype`
intrinsics because instance `getTime` and `toISOString` remain overridable.
Blob admission additionally reads intrinsic `buffer`, `byteOffset`, and
`byteLength` metadata through `%TypedArray%.prototype`, never from the value.
An unshadowed value whose direct prototype is the exact local
`Uint8Array.prototype` or the captured local Node Buffer prototype is already
a trusted runtime boundary, so it keeps its identity and prototype.
Foreign-realm views, subclasses, caller-owned custom-prototype values, and
values with own metadata shadows become clean local views; a Proxy over the
value and a detached view become issues.
A one-time agreement from public metadata is not authority because a stateful
prototype can lie on the driver's later read. These are ADMISSION-boundary
guards: the boundary normalizes an admitted value to a trustworthy local
representation, so
downstream layers keep plain `instanceof` on purpose. Import them
instead of defining the same representation check in another module. Do not use
them when the boundary needs stronger semantics such as a plain prototype,
finite/integer values, promise-like behavior, safe reads from hostile values,
or recursive JSON validation. Native array identity remains `Array.isArray`.

### Rule 7: One Identifier Codec, Below Every Boundary

`primitives/id-codec.ts` owns the identifier DOMAIN: which strings belong to
`{ format, prefix?, length? }`, what their canonical spelling is
(`canonicalizeId`), and the two physical conversions (`encodePhysicalId` /
`decodePhysicalId`). It is PURE and dialect-blind — it takes an
`IdRepresentation` (`"text"` / `"uuid"` / `"bytes"`), never a provider — which is
what lets the validation schemas admit with the same code the write path encodes
with. Choosing the representation belongs one layer up, to
`@schema/scalars/string/id-domain`'s `idStorageOf`; do not teach this module a
column type.

`primitives/id-formats-core.ts` owns the formats themselves: bytes, texts,
alphabets, lengths, entropy, the ULID sequence. It imports nothing and judges
nothing it assembles; `id-formats.ts` refuses, with the schema builder's
`ValidationError`, a length, an instant or a runtime a format has no value for.

`primitives/iso-core.ts` and `primitives/json-core.ts` own which ISO texts and
JSON documents are admitted, and their canonical form; `iso.ts` and `json.ts`
build the schemas on them. Both leaves, and `result.ts` under them, import no
error class and no schema, so `viborm/program/run` admits an input by the same
rule.

Admission is chained in ONE place, `buildValidator`, from the internal
`ScalarOptions.idDomain` (a sibling of `disallowZero`), and the domain is both
the first and the last word on the value: base type check → domain → a
caller's `.schema()` → domain again → transform. The first crossing gives a
custom validator the canonical spelling; the second is there because that
validator's OUTPUT is caller code — a Standard Schema may return any string —
so an alias it returns folds and a value outside the domain is refused at the
field's path with the same `Expected <domain>` an input gets, instead of
reaching the engine's binding invariant. The second crossing is chained only
when a custom schema exists, and no transform ever meets a domain
(`scalars/string.ts` is the one caller and a field state carries none). Every
identity-sensitive consumer downstream — cache key, captured row key,
`fkEquals` — therefore sees one spelling per identifier.
`scalars/string.ts` is the one place that passes it: from the field's own
declaration, or from the domain a FOREIGN KEY derives, which the registry reads
off the resolved index and threads through `getScalarsSchemas`. The four
compact formats also build a filter without `contains`/`startsWith`/`endsWith`/
`mode`, and `scalarInternKey` carries the domain so two fields share a filter
tree only when they share a domain.

EVERY operand the field takes is built from that domain-carrying base, not only
the comparison ones: `in`/`notIn` take a domain-carrying array (a module-level
list schema can hold no field's domain), and a compound selector's members are
rebuilt from the field's schema in `model/core/filter.ts` rather than read from
the pre-domain base `Model.id([...])` snapshotted at declaration time. An
operand that skips admission is refused later as an engine error — the wrong
boundary — and, worse, an unfolded alias hashes ONE identifier to two cache
keys, which is what normalizing at the args boundary exists to prevent.

`primitives/binary-shapes.ts` is the one normalization of every driver's binary
spelling — `Buffer`, `Uint8Array`, `ArrayBuffer`, a byte array, PostgreSQL's
`\x…`, MySQL's `base64:typeNNN:…`, plain hex. It REPORTS rather than throws: the
blob result parser and the id codec owe different messages, so the wording
belongs to them and only the classification belongs here.

### Rule 8: One Typed Validation Error Surface
`ValidationError.source` identifies the boundary that refused the value:
`operation`, `registry`, `schema-builder`, or `json-schema`. Operation failures
use V4001 and Prisma P2009. All other runtime-validation sources use V4002 and
have no Prisma equivalent. Primitive schemas return issues. Registry and public
conversion boundaries translate unexpected throws; no raw `Error` leaves this
directory.

---

## Anti-Patterns

### Unique Symbol for Branded Types
Using `Symbol("vibInferred")` instead of string literal. Breaks type inference across module boundaries.

### Async Validation
Adding `async` to VibORM validate functions. It violates the internal
synchronous contract and would force every trusted consumer to branch again.

### Domain-Specific Primitives
Creating `v.email()` in validation layer. Scalar-specific logic belongs in `src/schema/scalars/`.

### Throwing Exceptions
Throwing errors instead of returning `{issues: [...]}`. Standard Schema uses result objects.

Boundary APIs that must throw use `ValidationError`, never a generic `Error`.

### Mutable Schema State
Modifying schema after creation. Schemas should be immutable once constructed.

### Hoisting Operation Schemas Into Schema Layer
Putting `filter`, `create`, `update`, or model args schemas on scalar/relation/model internals loses source-model context and reintroduces the nested-create bug. Keep base scalar schemas in scalar state; keep operation schemas here.

---

## Two "Validations" in VibORM

**Common confusion:** There are two different validation concepts:

| Aspect | Validation (L1) | Schema Validation (L5) |
|--------|-----------------|------------------------|
| Purpose | Runtime input checking | Definition-time schema correctness |
| Location | `src/validation/` | `src/schema/validation/` |
| When | Query execution | Schema definition |
| Example | "foo" is a valid string | Relation references valid model |

## Coverage Gate

`pnpm test:coverage:validation` runs the validation, scalar, operation-schema,
and relation core projects as four sequential bounded parts, each with one
worker, a 768 MB heap, one coverage-processing worker, a 1536 MiB sampled
process-group RSS ceiling, and verified teardown. It merges those parts, writes
`coverage/validation/index.html`, and requires 100% statements, lines,
functions, and branches for `src/validation/**/*.ts`. This gate does not
include definition-time `src/schema/validation`.

---

## Adding New Primitive (Rare!)

This is rare - the existing primitives cover most cases.

1. **Create `primitives/{type}.ts`**:
   ```typescript
   export function myPrimitive(options?: Opts): VibSchema<In, Out> {
     return createVibSchema({
       type: "mytype",
       validate: (value) => {
         if (!isValid(value)) return { issues: [...] };
         return { value };
       },
     });
   }
   ```

2. **Export from `primitives/v.ts` and `index.ts`**:
   ```typescript
   export const v = {
     string, number, boolean,
     myPrimitive,  // Add here
   };
   ```

3. **Add tests**

## Adding Operation Schema Behavior

| Change | Location |
|--------|----------|
| Scalar filter/create/update behavior, one kind only | `src/validation/scalars/{type}.ts` |
| A filter or update shape several scalar kinds share | `src/validation/scalars/family.ts` |
| Relation nested create/update/filter behavior | `src/validation/relations/` |
| Model where/create/update/select/orderBy behavior | `src/validation/model/core/` |
| Operation args (`findMany`, `create`, etc.) | `src/validation/model/args/` |

Always preserve the registry boundary: operation schemas can read schema scalar/relation state, but schema classes must not import operation schema factories.

---

## Invisible Knowledge

### Why the space in `" vibInferred"`
Prevents collision with any user-defined property while remaining a valid object key. We tried `__vibInferred` but TypeScript's `keyof` would include it in unions.

### Why not Zod
Zod's `.infer` causes slow type checking with complex nested schemas (10+ seconds). Our branded approach is O(1) lookup. Also, Zod doesn't support the State generic pattern we need.

### Why set-theory optimization
Validating 10,000 records means 10,000 function calls. Branching inside each call adds up. Pre-computed validators eliminate runtime conditionals.

---

## Related Layers

| Layer | Relationship |
|-------|--------------|
| **Schema Scalars** ([scalars/AGENTS.md](../schema/scalars/AGENTS.md)) | Store scalar state and base schemas consumed by validation scalars |
| **Schema Relations** ([relation/AGENTS.md](../schema/relation/AGENTS.md)) | Store relation state and thunks consumed by validation relations |
| **Client** ([client/AGENTS.md](../client/AGENTS.md)) | Uses validation model schema types for operation payload inference |
| **Query Engine** | Uses `SchemaRegistry` for input validation |
