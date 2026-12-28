# AGENTS.md - VibORM Architecture Guide

## 30-Second Summary

Type-safe ORM with zero codegen. Types inferred from validation schemas, not generated.
**12-layer architecture:** validation → schema → query-engine → adapters → drivers → client → cache → instrumentation.

See `FEATURE_IMPLEMENTATION_TEMPLATE.md` for detailed layer-by-layer implementation guidance.

[ELEGANCE.md](ELEGANCE.md) is the shared design and review standard for semantic
ownership, lifetimes, composition and measured compression. Apply it within the
requested scope; layer guides and active plans own exact contracts and gates.

---

## Why This Architecture Exists

VibORM was designed to solve three problems that plagued existing ORMs:

1. **Code generation lock-in**: Prisma requires `prisma generate` after every schema change. We wanted instant type updates on save.

2. **Multi-database support without forking**: Drizzle has separate packages per database. We wanted one codebase supporting PostgreSQL, MySQL, and SQLite through adapter pattern.

3. **Type inference that scales**: Early attempts using `schema.infer` caused 10+ second type checking. The State generic pattern with branded types solved this.

These constraints shaped every architectural decision. When you wonder "why is this so complex?", the answer is usually one of these three.

---

## Layer Responsibility Matrix

| Layer | Location | Owns | Doesn't Own | Guide |
|-------|----------|------|-------------|-------|
| **L1: Validation** | `src/validation/` | v.* primitives, Standard Schema V1, the one fixed-decimal descriptor shape and codec, the one DateTime logical domain and physical codec, `SchemaRegistry` operation schemas | Scalar declaration logic | [validation/AGENTS.md](src/validation/AGENTS.md) |
| **L2: Scalars** | `src/schema/scalars/`, `src/schema/field-ref.ts`, `src/schema/hydration.ts` | Scalar classes, State generics, base scalar schemas, each field's frozen decimal-descriptor instance, runtime schema metadata | Operation schemas or a second decimal representation | [schema/scalars/AGENTS.md](src/schema/scalars/AGENTS.md) |
| **L3: Operation Schemas** | `src/validation/model/`, `src/validation/relations/` | where, create, update, args schemas | SQL generation | — |
| **L4: Relations** | `src/schema/relation/` | The two factories, the declaration state, the terminal capability surfaces | Pairing, ownership, query execution | [schema/relation/AGENTS.md](src/schema/relation/AGENTS.md) |
| **L5: Schema Validation** | `src/schema/validation/` | Definition-time validation; the ONE schema-wide relation topology owner (`relation-resolution.ts`) | Runtime validation | — |
| **L6: Query Engine** | `src/query-engine/` | Query structure, logic | **Database SQL** | [query-engine/AGENTS.md](src/query-engine/AGENTS.md) |
| **L7: Adapters** | `src/adapters/` | **Database-specific SQL** | Query logic | [adapters/AGENTS.md](src/adapters/AGENTS.md) |
| **L8: Drivers** | `src/drivers/` | Connection, execution | Query building | — |
| **L9: Client** | `src/client/` | Result types, proxies, schema/operation introspection | Query construction | [client/AGENTS.md](src/client/AGENTS.md) |
| **L10: Cache** | `src/cache/` | Query caching, invalidation | Query execution | [cache/AGENTS.md](src/cache/AGENTS.md) |
| **L11: Instrumentation** | `src/instrumentation/` | Tracing, logging | Query logic | [instrumentation/AGENTS.md](src/instrumentation/AGENTS.md) |
| **L12: Migrations** | `src/migrations/` | Schema sync, migration files, DDL | Schema definition | [migrations/AGENTS.md](src/migrations/AGENTS.md) |

**Two declared facts, everything else derived.** A relation declaration states
exactly two things at L4: the SLOT CARDINALITY its factory was spelled with
(`s.toOne` / `s.toMany`) and the TARGET DOMAIN its argument names (one model, or
a map of named variants). Who its partner is, which endpoint owns the foreign
key, whether storage is a row reference or a junction, whether that storage is
unique, and whether a singular slot may be empty are DERIVED once per schema by
L5's `relation-resolution.ts`, which publishes a `ResolvedRelationIndex`: one
contextual `ResolvedSlot` per (model, field). Every layer above threads that same
index by identity and reads the view it needs — clearability
(`@schema/relation/clearability`), and inside L6 the bound membership. No layer
stores a second copy of a topology fact, no consumer rescans for an inverse, and
no consumer invokes a raw target getter. When a question about an edge has an
answer, it has exactly one place that answers it.

**What that replaced.** These concepts are gone and must not come back under any
spelling: six cardinality-named relation factories; a declared four-way relation
type discriminant; a separate polymorphic relation field category with its own
model map; standalone pairing-name registries and consumer-side inverse scans; a
mutable relation source and `setSource()`; every inverse precedence ladder and
first-candidate fallback; ownerless warning-only edges; relation `.unique()`;
ordinary relation `.optional()`; partial foreign-key state admitted as a
relation, including zero-argument `.fields()`; junction `.A()` / `.B()`; parallel
variant target/value/through maps; the model-owned variant storage map and its
accessors; the query-scope polymorphic caches and `RelationInfo` facades;
synthetic carrier relations. There is no compatibility alias for any of them —
[docs/architecture/global-relation-cardinality-plan.md](docs/architecture/global-relation-cardinality-plan.md)
is the record of why.

---

## Schema Taxonomy

Use these terms precisely:

| Term | Meaning | Examples |
|------|---------|----------|
| **Field** | Umbrella model member. A model field is either a scalar or a relation. | `ModelShape = Record<string, Scalar \| AnyRelation>` |
| **Scalar** | Primitive/value field that maps to a column or column-like value. | `s.string()`, `s.int()`, `s.dateTime()`, `StringScalar` |
| **Relation** | Association field between models. | `s.toOne(() => user)`, `s.toMany(() => post)` |

`field` is correct when code or docs talk about model keys, selection fields,
foreign-key fields, compound fields, or the public relation `.fields()` API.
Use `scalar` when referring to primitive/value definitions, scalar classes,
scalar validation schemas, scalar factories, or `src/schema/scalars/`.

Do not put scalar implementations under `fields/`, and do not name scalar
classes `StringField`, `IntField`, etc. The concrete classes are
`StringScalar`, `IntScalar`, and so on.

---

## Critical Architectural Rules

### Authoritative facts and admission scope

Establish immutable facts once at their authoritative owner. Resolve admitted
operation meaning once within its admission scope. Consumers use those answers
instead of reconstructing them. Reobserve facts when their truth can change,
and validate at each genuine trust boundary. Every additional derivation or
check must name the distinct fact or boundary it owns.

### Rule 1: Query Engine / Adapter Separation ⭐ MOST IMPORTANT

**The Golden Rule:** Query engine NEVER generates dialect-specific SQL. ALWAYS delegate to adapter.

```typescript
// ❌ WRONG: Hardcoded PostgreSQL in query-engine
sql`COALESCE(json_agg(...), '[]'::json)`

// ✅ RIGHT: Delegate to adapter
ctx.adapter.json.agg(subquery)
```

**Why this exists:** Early VibORM had PostgreSQL syntax scattered throughout query-engine. Adding MySQL support required touching 50+ files. The adapter pattern fixed this - now adding a database means implementing one interface, not hunting for hardcoded SQL.

**The boundary:** Query engine decides WHAT to query (structure, joins, conditions). Adapter decides HOW to express it (syntax, functions, quotes).

**See:** [query-engine/AGENTS.md](src/query-engine/AGENTS.md), [adapters/AGENTS.md](src/adapters/AGENTS.md)

Snowflake, BigQuery and ClickHouse are read-only. Their driver contexts
refuse writes before planning and their transports refuse raw execute verbs.
Only introspection and the CLI register all three catalog drivers alongside
the writable migration drivers. Snowflake and BigQuery share a windowed
relation plan. ClickHouse accepts flat reads and refuses relation queries
before HTTP. Its sparse primary indexes never establish identity. BigQuery
and ClickHouse render named parameters directly from `Sql.strings`. Keep
wire JSON, catalog and JWT keys protected in `SERIALIZED_BOUNDARY_FILES`.

### Rule 2: Natural Type Inference (No Assertions)

Never use type assertions. Types flow from validation schemas:

```typescript
// ❌ BAD: Type assertion breaks inference chain
const schema = v.object({ name: v.string() }) as SomeType;

// ✅ GOOD: Natural inference
const schema = v.object({ name: v.string() });
type Input = InferInput<typeof schema>;
```

**Why this exists:** Type assertions (`as`) hide mismatches that surface as runtime bugs. The entire type system is designed so you never need `as` - if you do, something is wrong upstream.

### Rule 3: Lazy Evaluation for Circular References

Relations use thunks `() => Model` to break circular dependencies:

```typescript
// User references Post, Post references User
const user = s.model({
  posts: s.toMany(() => post),  // Thunk defers evaluation
});
const post = s.model({
  authorId: s.string(),
  author: s.toOne(() => user).fields("authorId").references("id"),
});
```

**Why this exists:** JavaScript can't reference a variable before it's declared. Thunks defer the resolution until the model is actually used, breaking the circular dependency.

### Rule 4: Immutable State with Chainable API

Every scalar/model modifier returns a NEW instance:

```typescript
// Each call returns new instance, original unchanged
s.string()           // StringScalar<{type: "string"}>
  .nullable()        // StringScalar<{type: "string", nullable: true}>  ← NEW instance
  .default("hello")  // StringScalar<{..., default: "hello"}>           ← NEW instance
```

**Why this exists:** TypeScript tracks the State generic through each transformation. Mutation would break this - the type would show `nullable: true` but the runtime value wouldn't have it.

### Rule 5: Typed Fallback Batches and Proven Result Consumption

Sequential transaction fallback preserves statement semantics: model and safe
`Sql` prepared statements use typed execution, while only internally marked
verbatim raw statements use raw execution. Do not infer rawness from a public
shape or add a public batch discriminant.

`_prepare()` retains private typed provenance without running statement
transforms. Actual batch dispatch observes each prepared entry and runs its
eligible transforms once before the first provider statement, so a refusing
transform stops the batch before any provider effect. Sequential fallback
then dispatches and completes each statement separately; a canceled entry
produces no provider log.

Provider transport is borrowed by default. Only the exact stock SQLite3 driver
with unchanged typed execution/parser surfaces hands out its provider's own
positional rows (`src/drivers/positional-result.ts`). A subclass, execution
override, parser middleware, or foreign client stays borrowed.

The executor keeps execute → proof → parse lexical: execute the exact typed
entry, recheck the same active producer, then synchronously parse that exact
result.
Do not publish an ownership flag, marker, token, result property, or public API.
The operation shell exposes only the internal result-preparation capability;
the generic executor imports no concrete operation.

The compiled row parser is the sole owner of `identity`, `reusable`, or `copy`.
Every collection result gets a fresh public outer array. An identity row may
pass through unchanged; a reusable row may be updated only under the executor's
lexical proof; a copy-policy row always gets a fresh object. Shape-changing
rows copy. Provider-supplied nested object graphs are never mutated; a native
identity row may pass unchanged, but any row that needs decoding uses the copy
path. A nested relation graph may be updated in place only when the relation
carrier parser created it with `JSON.parse`, completed structural validation of
the fixed or variant carrier and its full row set before mutation, and decodes
it through the existing nested parser.

### Rule 6: One Extension Mechanism, Built From Parts That Carry Their Code

An extension is `extension(name, ...parts)` (`src/extensions/extension.ts`):
one immutable value with a non-empty name, unique in a chain, and up to
eight parts (the runtime takes any number; the types take eight,
positionally, each part typed against the client `$extends` is called on
and the facts of the parts before it, `src/extensions/contract.ts`). It is
always applied as `client.$extends(extension(…))`, and an official extension
the same way: `$extends(softDelete(config))`, `$extends(permissions(config))`,
`$extends(cache(config))`, `$extends(defaultOmit(config))`. `$extends()` has
one signature, an extension value: no object literal, no function of the
client, no two-step form (`softDelete(config).rows`/`.methods` are gone), no
`defineExtension`, `defineHooks` or `enableExtensions`. `parts<Of>()`
(`parts.ts`) binds the same builders' types to a client or a schema for an
extension written apart; an extension meant for any client is written with
plain `extension(…)` and words held apart from the rule, its names checked
by `$extends()` (`tests/fixtures/extension-recipes.ts`).

The parts: the six primitives `call`, `unit`, `args`, `rule`, `defaults`,
`methods` (written `methods` for `$` client methods and `modelMethods` for
model methods: each brings its half of `methods.ts`, `clientLayer` or
`modelLayer`, so an extension carries only the half it writes), plus
`around` (a `call` with a second moment), `fields` and `disclosure`. Everything else is a word, a top-level function or value of
its own: `target(…)` and the sets `reads`, `writes`, `deletes`, `selecting`,
`models` (`on.ts`; not `on`, which is `viborm/on`'s); `watch`, `settled`,
`again`, `via` (`call-words.ts`), `key`, `codec`, `database`; `arg`, `now`,
`row`, `exists`, `when`, `unless`, `provided`, `nothing` (`rule-words.ts`);
`only`, `check`, `gate`, `facts`, `keep`, `lazy` (`judge-words.ts`);
`within` (`confine.ts`);
`omitted` (`defaults.ts`); `oneOf`, `accepts`, `bound` and the modifiers
`.on`, `.models`, `.required`, `.default`, `.volatile` (`args.ts`); and for
units `text`, `parameters`, `driver`, `failure`, `correlation`, `table`,
`statements`, `origin`, `statement`, `run`, `note`, `notes` (`unit-words.ts`),
`work` (`observation.ts`) and `disclosed` (`disclosed.ts`). `src/extensions/index.ts` is the intentional
surface; `tests/package/public-surface-golden.mjs` pins it. Do not add a
middleware or plugin registry, a priority, extension removal, a public
execution token, an operation program, or a member that a part does not own.

**The weight principle, which every change here must keep.** What a program
does not import is not in its bundle. esbuild drops unused top-level
declarations but never code inside a function or a class's methods, so a
shared function that names an optional feature puts it in every caller's
bundle. Hence: a word brings its code, a plain key cannot. Each builder lives
in its own module and returns its part, which carries its state and its
code; a builder never names a word, it calls what the value carries
(`CarriedValue.join(site)` and `PredicateWord` in `rule-words.ts`; `only`,
`check`, `gate`, `facts`, `keep`, `lazy` and `omitted` are classes whose
`join` writes their own state and brings their own part: `entries.ts`,
`judge.ts`, `produced.ts`, `projection.ts`, `kept.ts`,
`default-omit-identity.ts`); `around` is a separate export, never a
property of `call` (a property assigned to an exported function is a module
side effect esbuild keeps); the code that watches writes comes with the sets
that name writes (`writes` and `deletes` carry `watchPart`), so a `call` that
only patches carries none of it; `settled` brings the collector of a
transaction scope by value where it registers (`collect`), so a part that
never imports it pays nothing for it; a feature with a cost is a word (`only`
is why `update.where` is written `only(where)`: what a rule of filters alone
does not carry). An official extension's entry imports the values it uses
from the modules that define them, never from an index. Measure with
`node scripts/extension-bytes.mjs` (the `pg-one-*` fixtures of
`scripts/bundle-fixtures/`, one part each, and one fixture per official
extension); `docs/content/docs/extensions/create.mdx` carries the figures of
the release. `src/guards/` (`viborm/guards`: `guards` and `slowQueries`) is an
official extension kept on the same public-only contract and covered at 100%
under the extensions lane. `src/postgres/stream/` (`viborm/postgres/stream`:
`stream` and `streamBatches`) stays out of `PendingOperation.prototype` so
non-streaming apps pay zero bytes for cursors; it reads the operation's driver
and post-patch admitted arguments through `TransactionOperationOwner`
(`src/query-engine/transaction-operation.ts`).

**What an application that applies no extension carries:** the client asks
the chain, and a part's state on the chain carries the code that runs it
(`chain.watch.watch`, `chain.args.admit`, `chain.observation.run`), so the
client, the engine, the executor and the drivers import no builder. What
core imports of `src/extensions` at runtime is how a transaction scope runs
(`transact` and `scopeOf`, `coordination.ts`: what its calls register waits
in the scope, whose collector the first registration installs),
`isAppliedExtension` (`extension.ts`) and the `SCOPE` symbol (`origin.ts`);
the unit records (`unit-source.ts`), the handler and write-outcome types
(`query.ts`), the call's row scope (`row-domain.ts`), the chain's state
(`chain-state.ts`, through `chain.ts`), the admitted arguments
(`arguments.ts`), the call's origin (`origin.ts`), `Judge` and `Projection`
(`judge.ts`, `projection.ts`, for Raptor 3's row scope), and the vocabulary
and method types (`contract.ts`, `methods.ts`) are imported for their types
only. It must not grow by
one byte (`pg-representative`, measured by `extension-bytes.mjs`: 508,070
bytes minified on `f34031a03`, of which 646 come from `src/extensions`): a chain member a core path reads is named short, since
minified property names are kept.

**The chain.** `src/extensions/chain.ts` is the one mechanism. An extension
value (`extension.ts`) is a name and its parts; `$extends` hands them to
`appendParts`, which runs each part's phases, `declare`, `join` and `seal`,
for every part before the next phase starts, so a part never depends on the
order the parts were named in. A part (`ExtensionPart`) is what a builder
returns: its own state, and the phases it needs; a part another needs
beside it is brought by `bring` (`Application`), each once. Two parts of one extension meet only through the `Application`:
what one writes in `declare` the others read in `join` (`args` declares the
extension's arguments on `next.args` and `owner`, which `call`, `around`,
`rule`, `defaults` and `keep` read); a word brings the part it needs with
`bring` (`keep` its kept rows, `omitted` its omission); and `shared(key,
make)` keeps what the parts make of one schema, once per extension and
schema (the one rule layer an extension's `rule` parts write, a `defaults`
part's reading), which is also what keeps an admitted layer admitted for
every client of the schema. Of `src/extensions`, `chain.ts` imports only
`chain-state.ts`; it names no member, no part, no capability and no official extension
(`tests/contracts/architecture/extension-system-census.core.test.ts`);
every member of `ResolvedExtensionChain` is written by a part and named
after the word that brings it (`call`, `around`, `rewrites`, `watch`,
`rules`, `defaultData`, `defaultOrder`, `fields`, `args`, …). A part is
trusted code made by a builder, not hostile data: nothing is read
defensively and nothing internal is frozen; what is frozen is what a
promise pins (an extension value, `c.args`). No module holds a registry of
extensions or parts; what `src/extensions` keeps at module level is per-
object caches (`WeakMap`s keyed by the object they describe) and one empty
constant, listed with `src/on`'s name counter in the census's
`MODULE_STATE_LEFT`, which may only shrink, and the census refuses a
module-level assignment (an import that brings code).

**The life of a call.** The pending operation owns the admission record.
Unit `operation` begins (`observation.ts`, the one generation of unit
handlers); the chain's arguments are taken out of the call's arguments and
validated once (`arguments.ts`: shown only to the declaring extension's parts
as `c.values` and to the chain's rules as `arg(name)`; a `bound` argument
only from a view's `scope.$bind`; one name space per chain, a name declared
twice refused, in one extension too); first moments run in chain order,
synchronously, before validation (`call.ts` `runFirstMoments`: each sees the
patches before it; `c.set` refuses a shape key, an argument name and a raw
query's arguments; what a handler throws refuses the call, a `VibORMError`
as it is, anything else as the cause of a `QueryError` naming the
extension; a promise, or a function returned from `call`, is refused);
default omission and computed fields are planned; validation and
preparation; second moments nest, the first applied outermost, `{ inner:
true }` parts nearest the core whatever the order (`aroundPart`, `call.ts`);
rewrites
(`statement.ts`, units declared `{ rewrites: true }`, per logical
statement, in chain order); rendering, the parameter snapshot, the
connection; one `statement` unit per physical send (a native batch is one,
`statements(u)` its members); the driver; the result read; computed fields
attached; unit `operation` ends. Once `run()` starts, the child is
authoritative: its error is the call's whatever the handler throws after,
and there is no aggregated error anywhere. A direct read may call `run()`
again after its handler returned (the replay runs the core alone, unawaited).
`settled` functions run when the write is durable (after the outermost
commit; never after a rollback; also for a write that may have committed,
and for `$executeRaw`/`$executeRawUnsafe` in a target-less `around`), all
of them, in chain order, the first fault rejecting the call. A unit handler
is awaited and what it throws fails the call: core contains no observer's
faults. `watch`/`settled` in a part whose target brings nothing that
watches writes are refused (`TypeError`), never ignored. In
`$transaction([...])` every member finishes its first moments and reaches
`run()` before any driver work (`array-admission.ts` owns that latch).

**Rules and defaults are not moments.** The engine applies them wherever a
model appears in a query, asking the call's row facts; Raptor 3 receives
those facts (`raptor3/shared/row-scope.ts`: domains by purpose, tombstones,
one instant, the values its predicates read by argument name) and never a
mode or an extension name (see `src/query-engine/raptor3/AGENTS.md`).
`rule.ts` and `admission.ts` check each entry once per schema at
`$extends()` (an unknown model, field or key, a `target` naming an unknown
model or operation, an argument no extension of the chain declares: D7),
the layer admitted once per extension and schema by its own part;
`rows.ts` binds one domain per application, and a call only looks its
facts up: there is no mode. `when` and `unless` fold per call (`layers.ts`),
a layer whose `when`s and `unless`es all apply nothing states nothing, and
calls that pass the same closed (`oneOf`) values share their facts and
read view. A key an entry leaves out adds no
restriction; `update.fields[f].where` replaces `update.where` for a write of
`f`; `check` is the only re-judgement and is stated in SQL only where the
update writes a field its predicate reads; a `lazy` entry is read when its
model is first needed. A projection key a `facts` declares (`$access`) is
admitted by the operation's own `select` and `include` schemas, inside
`parseProviding` (`projected.ts`, `src/validation/primitives/object.ts`),
never taken out before validation and put back after: it stays where the
caller wrote it, an empty `select` holding it as `false` is refused as any
empty `select`, and no `data` admits it. `defaults` (`defaults.ts`, `order.ts`, `stamps.ts`,
`plain-domain.ts`) brings neither the prepared filter domain nor argument
admission. Inside a filter's own relation reads every other layer reads at
its default and never its own (`PreparedDomain.defaults`, the `Queries`
exclusion stack): an argument with a default is read at it there, whatever
declared it, and a delete that keeps its rows takes only what those
defaults show. A `keep(when(…))` or `keep(unless(…))` is its own test,
which `kept.ts` reads per call. There is no runtime order guard: every method runs
through the whole chain of the client it is called on; the order rule is
TypeScript's alone (a part typed against a result declares the `consumer`
fact, and a later rule that hides rows or a later omission fails to type;
a `modelMethods` factory that takes nothing types its methods through `this`
and `DelegateOperationResult`).

Raw Date admission has two non-redundant boundaries. `src/client/raw.ts`
refuses invalid caller input before any first moment runs;
`src/drivers/provider-parameter-snapshot.ts` revalidates and detaches raw Date
leaves after the last rewrite and before direct or batch provider
dispatch. Resolving a caller-supplied `Sql` first creates one operation-owned
flat projection: query inspection, transaction preparation, and provider
dispatch read the same statement strings and top-level value slots even when
the caller mutates the original fragment during asynchronous pre-`run()`
work. It snapshots every admitted data-descriptor ordinary JSON record and
plain array as one stable own-descriptor view, preserving provider-visible
aliases, cycles, sparse arrays, and property descriptors. Admitted foreign
built-in containers normalize to local built-in prototypes; null-prototype
containers remain null-prototype, so caller-owned prototypes do not survive the
snapshot. Classification does not invoke accessors, iterators, or `toJSON`;
Proxy reflection traps can run while presenting the captured view, so the
captured view rather than the later Proxy reaches dispatch. An array with
custom inherited behavior, an indexed accessor, or custom `toJSON` is refused
because provider array semantics would otherwise bypass Date validation.
Custom-prototype records, record accessor carriers, custom-`toJSON` records,
and provider-native objects remain opaque: VibORM does not interpret or detach
values behind that provider-owned boundary. A queued prepared driver batch
detaches both its admitted public parameter graph and its private prepared-`Sql`
provenance. The finalizer recognizes raw work through
`context.model === "$raw"`;
non-raw statements retain their shallow parameter-copy path because typed input
was validated upstream and rewrites are trusted.

**Official extensions are built with public names.** Each is an ordinary
`extension(…)` of public parts, applied in one step, in any order.
`tests/contracts/public-client/extension-imports.core.test.ts` holds
`viborm/cache`, `defaultOmit`, `viborm/instrumentation`, `viborm/on`,
`viborm/ordering`, `viborm/permissions` and `viborm/soft-delete` to names the
public entries export. What an official extension lacks is a capability to
make public for every author, never a friend import to add: the
instrumentation presents failures through `disclosed`, the word any logging
extension uses. No official extension is
authenticated by identity; the engine names none (the same census). Two
official extensions talk only through public facts: the cache publishes
its units' presentation as notes (`InstrumentationNote`), which the
instrumentation presents whoever wrote them.

- `defaultOmit(config)` (`src/client/default-omit-extension.ts`, entry
  `viborm/client`): `defaults(() => entries)` with `omitted`, named
  `viborm.defaultOmit`, so a chain applies it once; the omissions of
  different extensions' `defaults` add up per model.
- `softDelete(config)` (`src/soft-delete/index.ts`): `args` (`deleted`,
  with a default, on `selecting`; `mode` on the deletes of the managed models), a
  `rule((schema) => …)` whose entries write `root`/`related` with `when`
  and `unless` and `delete.instead` with `keep(unless(arg("mode"), "hard",
  { [deletedAt]: now, … }))`, after checking each marker is a nullable
  `DateTime`, and `modelMethods` (`restore`, `restoreMany`, `purge`,
  `purgeMany`, typed through `this`). `tests/package/soft-delete-consumer-smoke.mjs`
  rebuilds it from the packed package.
- `permissions(config)` (`src/permissions/`): one `rule((schema) => …)`
  whose every listed model is a `lazy` entry compiled the first time a call
  needs it (`compile.ts`, once per schema, again for a schema that gained or
  swapped a model), one rule of `confine` for `tenant`, `args` (`actor` and
  `scopes`, `bound` and required, `.volatile()` unless `cache: "allow"`;
  `as`, with a default, on `selecting`, each model's entry testing only its
  own `as` values), a `call` refusing a call the policy cannot reach
  with `ForbiddenError` before validation, and `methods` for `$as`. One
  row's `$access` (`facts`) answers what a check asks: `can` and `assert`
  are gone. Its only runtime export is `permissions`;
  applications own field names, membership, grant, credential and role conventions through explicit
  predicates. `src/permissions/rules.ts` owns `Rule`, `Where` and rule functions' readonly
  model `name` and `actions` metadata; no graph traversal or domain helper API is
  shipped. CRUD permissions are `create`, `read`, `update` and `delete`;
  `operations` remaps read/update/delete only. Creation uses `create` independently
  of update and evaluates the proposed row. Without an `actions` graph a model's
  actions are create, read, update and delete, and any other rule key is refused;
  a model's `actions` graph declares custom actions and adds implications; the
  retired global `levels` is refused. The default graph makes update and delete
  imply read; create implies nothing. An action a model does not grant is
  written as a filter that takes no row (`only(nothing)`), since a key a
  `rule` entry leaves out restricts nothing.
  A rule's `true` grants; a directly declared literal `false` blocks inherited
  grants, while a callback returning `false` or an omitted rule supplies no direct
  grant. Global and model `mandatory` are action-independent predicates;
  the retired top-level `limit` is refused. Inherited rules and their nested
  callbacks evaluate the declaring action and reuse that predicate unchanged;
  grouped declarations evaluate separately per action. `$as(actor, scopes?)` binds
  optional exact `model.permission` credential scopes. Omission adds no credential
  restriction; an empty list denies all; supplied scopes follow the same action
  graph and intersect model grants, mandatory restrictions and field protections.
  Scopes never override `false`. Service identities use the application's actor
  schema and need explicit model grants; the server authenticates their keys.
  `$access` always returns an action-keyed boolean map, including inside each
  polymorphic variant. Variant projection admission preserves both evidence keys
  and explicitly selected gated fields, with the same refusal as an ordinary
  relation; default selection omits unreadable fields. The retired `arms`
  and `within` keys are refused rather than admitted as implicit actions.
  Comma-separated rule keys assign one rule to individual actions, with surrounding
  ASCII whitespace ignored. `compile.ts` resolves the graph, rule bindings and
  evidence together; overlapping assignments, empty members and grouped reserved
  keys are refused. Graph edges and call sites still name single actions.
  `$as` rejects missing required actor fields at binding. Permissions adds no
  absence guard: an optional actor value read outside an authored `$if` closes
  the whole permission, its other alternatives and inherited grants included,
  so an author guards each rule or alternative that reads one.
  An authored `$if` is only a condition: a guard that skips inside NOT, none,
  isNot or every (or in a rule read at an action name under one) makes the
  negation hold, so a negated alternative is guarded outside its negation.
  A written foreign key needs a target the actor reads; a `create` rule equating
  it with a readable row's key restricts the row, never grants the target.
  Predicate simplification preserves row truth and conditional actor dependency
  checks. Conditional read summaries include AND-false and OR-true folding and
  distinguish scalar from whole-list parameters. Unproved or unsupported shapes
  remain unchanged.
  `tests/package/permissions-consumer-smoke.mjs` runs §1.1 and the blog from the
  packed package.
- `on(hooks, { onError })` (`src/on/index.ts`): a `call` on
  `target(hooked, "create")` that only makes `$extends()` check the hooked
  models, and a `call` on `target(writes)` that `watch`es the rows a write
  wrote and is `settled` after its commit. Each `on()` is an extension of its
  own name (`viborm.on`, `viborm.on.2`, …). The engine shows the rows to the
  write's sink, `src/query-engine/write-sinks.ts` (keyed by the operation's
  attribution, registered before any planning), and `written.ts` tells each
  watch. A root upsert reports its arm: its `INSERT … ON CONFLICT` fold
  returns the adapter's `mutations.upserted` marker (PostgreSQL's
  `xmax = 0`) beside the row, and where an adapter has none a probe of the
  key rides the same unit just before it. Nested writes report through the
  same sink: where it `wants` a model, the write store
  (`raptor3/write/store.ts`) reads each written row by key (before a delete; a cleared foreign key's rows
  before, reported cleared) in the operation's own unit, and a nested
  `updateMany`/`deleteMany` returns its rows from its own `RETURNING`. A
  write nothing wants sends exactly the statements it sends unwatched. The
  caller's value is cut back to its own projection before any extension sees
  it. A failing hook never fails its write: its error goes to `onError`,
  else `console.error`.
- `ordering(config)` (`src/ordering/`, plan
  `docs/architecture/ordering-extension-plan-2026-10-31.md`): `defaults((schema)
  => …)` writing each model's `orderBy` (the list's fields then the key,
  applied by `Queries.#ordered` in `raptor3/shared/sql-queries.ts` at root
  `findMany`/`findFirst`, to-many projections and paged aggregate windows,
  never in `#page`) and a `create` value `appendKey(within)` (an
  `InsertValue`, `raptor3/shared/insert-value.ts`: every INSERT path of
  `OperationContext` asks it for its values once the rows are final), and
  `modelMethods` (`move`, `rekey`, lazy thenables an array transaction refuses
  before any statement). `appendKey`
  (`src/ordering/append.ts`, a `computed()` value) answers with one SQL
  expression per row over `MAX(key)` of the row's list
  (PostgreSQL, SQLite), or, on MySQL outside batch preparation, with keys it
  computes after one consistent read. Ordering writes no SQL past the
  client. The SQL it writes (the move's subqueries, respacing's ranks) reads
  `model AS alias` beside a `RowsOf` (`raptor3/shared/rows-of.ts`), which the
  operation's `Queries` settles to the call's root domain at that alias when
  it lowers the caller's fragment (`Queries.settleRows`), so every extension
  applies to it as to any read. Respacing (`rekey`, and `move` on a tie or a
  used-up gap) is one `updateMany` through the delegate, its key a
  `JoinedValue`: a derived table ranking the lists' members maps each to a
  short key between the keys around the place it takes, joined by
  `adapter.mutations.updateFrom` (`UPDATE … FROM` on PostgreSQL and SQLite,
  `UPDATE … JOIN` on MySQL), never a correlated subquery, because SQLite's
  subqueries see the rows its UPDATE already rewrote. A row is written only
  while it holds the list and the key it was ranked with. Running window
  frames only (`UNBOUNDED PRECEDING`, the upper bound read backwards).
- `cache(config)` (`src/cache/extension.ts`, see `src/cache/AGENTS.md`):
  `args` (the mutation option `cache` on `writes`; `cacheRead`, `bound`,
  which `$withCache()` binds), a `call` on `target(writes)` whose `settled`
  invalidates, an `around` on `target(reads)` with `{ inner: true }` keyed
  by `key(run)` and storing the driver's rows through `codec(run)` (a hit
  is decoded again by the engine), and `methods` (`$withCache`,
  `$invalidate`, which uses `settled(scope)`), typed as any extension's
  client methods are, through its own facts (`CacheMethods`, each method
  typed through `this` from the client it is called on, the view by
  `CachedClientOf`): neither the contract's `Facts` nor the client names
  the cache. Its scope is derived from the
  private storage revision (`r6`), `version`, and `database(x)`
  (dialect and SQL namespace), memoized by value inside the extension —
  never add a registry to hand an old one back.
- `instrumentation(config)` (`src/instrumentation/extension.ts`): one
  `unit` part over every kind and a `disclosure` part for its
  `diagnostics`; with neither tracing nor logging, the `disclosure` part
  alone. It contains its own failures; core contains none.

### Rule 7: One namespace, owned by the adapter

`adapter.namespace` is the ONE representation of a driver's SQL qualification
target — a PostgreSQL schema, a MySQL database, a requested Vitess keyspace
qualifier — resolved once at construction from the public `namespace` driver
option. PostgreSQL defaults to `public`; unbound MySQL/PlanetScale leave it
`undefined`; SQLite adapters carry no such property. Its immutability rides the
INSTALL — own, non-writable, non-configurable — not a ban on copies: models,
relations, query scopes, operation programs, result types, journals, cache
identity, and instrumentation read it or do without it, and the two readers that
deliberately capture it once — the bound migration driver at bind time, and the
`database(run)` a cached read takes when it is served — cannot go stale
because the property they read can never be reassigned.

Every VibORM-generated persistent-object reference goes through
`identifiers.table()` (runtime) or a migration driver's qualifier, both composing
through `src/sql/identifiers.ts`. Statement-local names, raw SQL, and stored
MySQL artifacts are the explicit exceptions. Runtime emits neither
`SET search_path` nor `USE`, there is no second configurable source, no
per-model or per-query namespace, no compatibility alias, and no SQLite
attachment equivalent — `tests/contracts/architecture/database-namespace-census.test.ts`
enforces all of that against shipped source.

MySQL2's `migrationNamespaceAttestation: "non-redirecting"` is an independent
transport assertion, never a target and never inferred from a URL, class, host,
handshake, or server version. `db.namespace` is only the OpenTelemetry
attribute; there is no client-level namespace accessor.

**See:** [docs/content/docs/drivers/namespaces.mdx](docs/content/docs/drivers/namespaces.mdx),
[adapters/AGENTS.md](src/adapters/AGENTS.md)

### Rule 8: One fixed-decimal language

`s.decimal({ precision, scale })` is the sole public decimal declaration.
`src/validation/primitives/decimal-codec.ts` owns the one structural descriptor
shape and the field-aware codec. Each scalar validates hostile input once and
freezes one instance of that shape in scalar state as the field's sole
precision/scale source. The codec owns canonical private text,
logical/coefficient conversion, provider scalar/list crossings, and final fresh
`Decimal` construction. Do not add a zero-argument or native decimal mode, a
client string/number result option, an ORM Decimal wrapper, a partial update
bag, or an adapter-wide exact-decimal refusal.

PostgreSQL stores `NUMERIC(p,s)`, MySQL stores `DECIMAL(p,s)`, and SQLite stores
a checked scaled integer coefficient. Decimal lists use native numeric arrays
on PostgreSQL and coefficient-string JSON containers on MySQL/SQLite. Public
typed leaves are fresh `Decimal` values; cache and identity remain canonical
strings. Raw SQL stays physical and receives no descriptor-aware scaling.

`tests/contracts/architecture/decimal-language-census.test.ts` guards the six
retired language shapes across shipped source. Behavior tests own exact
provider answers; the census owns the absence of a second language.

### Rule 9: One DateTime domain

`src/validation/primitives/datetime-values.ts` is the semantic owner of the
public DateTime domain. A timestamp must name a real proleptic-Gregorian date,
use hours `00` through `23` (with minute and second `00` through `59`), use `Z`
or a signed offset no wider than `±23:59`, and represent a UTC instant in the
inclusive range `0000-01-01T00:00:00.000Z` through
`9999-12-31T23:59:59.999Z`. ISO admission, result parsing, and the SQLite
numeric physical codec consume that one owner; do not copy its calendar,
clock, or epoch-bound rules.

SQLite scalar DateTime storage has three declared physical forms: timestamp
TEXT, epoch-millisecond INTEGER, and Julian-day REAL. Every admitted logical
millisecond can be written to and decoded from the REAL form; binary floating
point is rounded back to the logical millisecond rather than used to reject a
valid public value. Migration SQL mirrors the public timestamp grammar and
imports the exact epoch bounds from `datetime-values.ts`. Raw SQL remains
physical and receives no DateTime conversion.

### Rule 10: One GeoPoint language

`s.point()` and `v.point()` share the one exact `{ longitude, latitude }`
value vocabulary owned by `src/validation/primitives/geo-values.ts`. The
import-free leaf also owns the query-only `GeoBounds`, `GeoPolygon`, and
`GeoArea` shapes. `geo-point-codec.ts` alone interprets point values, while
`geo-area-codec.ts` alone interprets bounds, the polygon's shape and its
admission geometry: VibORM owns the spherical rules that refuse a polygon with
no single meaning (a crossing, touching or zero-area ring, a hole not strictly
inside or meeting another) and its stated domain choices (the 1e-9-degree
resolution, the 0.01-degree near-antipodal edge, a vertex on a pole, a ring
around a pole or over both), each with its reason in the codec's header; a
new refusal needs a reason of that kind, never "invalid geometry". The
provider owns predicate execution and the documented ways its reading
differs (never a reason to refuse a valid polygon). Do not
add `x`/`y`, `lat`/`lng`, GeoJSON, configurable SRID, native point overrides,
ORM point arrays, generic geometry operations, or a second validator.

`DatabaseAdapter.geoPoint` is the sole physical SQL protocol. Construction
snapshots it as one frozen, non-writable fact; optional polygon/distance member
presence proves the tier. Query code decides equality, bounds, polygon,
distance, and projection structure; the adapter alone spells provider SQL.
PostgreSQL uses fixed EPSG:4326 PostGIS, MySQL uses fixed SRID 4326, and SQLite
uses the checked canonical JSON carrier. Raw SQL remains physical.

Migration drivers alone own the three physical types, legal spatial indexes,
introspection, and PostGIS preflight. PostgreSQL never installs PostGIS. Full
provider claims require executed provider evidence; PlanetScale stays preview
until its hosted DDL/function/migration contract is proven. The shipped-source
GeoPoint census owns absence of retired and duplicate languages.

---

## Type Flow (High-Level)

```
User writes:           s.string().nullable()
                              ↓
Scalar creates State:  StringScalar<{type: "string", nullable: true}>
                              ↓
Scalar state stores:    v.string({nullable: true}) as base schema
                              ↓
SchemaRegistry builds: operation schemas from full model graph context
                              ↓
Type inference:        InferInput<schema> → string | null
                              ↓
Client uses types:     orm.user.findMany({ where: { name: ... }})  // Fully typed!
```

**Key insight:** Types flow DOWN through this chain. If types are wrong at the client level, the bug is upstream in schema or scalar definition.

---

## Navigation: Which Layer Do I Modify?

| I want to... | Start here | Also touch |
|--------------|------------|------------|
| Add new scalar type | [schema/scalars/](src/schema/scalars/AGENTS.md) | Update `Scalar` union in `base.ts` |
| Add query operator (e.g., `contains`) | `src/validation/model/core/` or `src/validation/scalars/` | + query-engine + [adapters/](src/adapters/AGENTS.md) (all 3!) |
| Fix operation input type inference bug | [client/](src/client/AGENTS.md) | Check validation model/scalar schema types upstream |
| Add migration operation | [migrations/](src/migrations/AGENTS.md) | + migration drivers (postgres, mysql, sqlite, libsql) |
| Add storage driver | [migrations/](src/migrations/AGENTS.md) | Extend `MigrationStorageDriver` |
| Add relation feature | [schema/relation/](src/schema/relation/AGENTS.md) | + `src/validation/relations/` if query inputs change |
| Add cache backend | [cache/](src/cache/AGENTS.md) | Export from main index |
| Add cache invalidation option | [cache/](src/cache/AGENTS.md) | Update `schema.ts` |
| Add tracing span/attribute | [instrumentation/](src/instrumentation/AGENTS.md) | Update `spans.ts`, `presentation.ts`; core only publishes neutral facts |
| Add logging level | [instrumentation/](src/instrumentation/AGENTS.md) | Update `types.ts`, `logger.ts` |
| Change list ordering | `src/ordering/` (`keys.ts` decimal keys, `append.ts` per-dialect appends, `index.ts` config, `move`, `rekey`); the default order in `src/extensions/order.ts` (a `defaults` part's `orderBy`), applied by `Queries.#ordered`; `InsertValue` seam in `raptor3/shared/insert-value.ts` | Keys stay digits only (collation-proof); appends go through `InsertValue`, never a read in `Commands`; `tests/contracts/public-client/ordering*.ts`, `extension-order.core.test.ts`, provider `*-ordering.test.ts` |
| Change how a compiled plan runs | `src/program/` (`types.ts` the JSON plan, `run.ts` the runner of one plan and, by the same `encode`, of a group (`runMany`), `send.ts` the client helpers; entry `viborm/program/run`) | Imports codec leaves only, never the engine, a schema, an adapter, a driver or `@errors`, and stays under 15 kB gzip for a single sender (`d1Send`) and 16 kB gzip with all five `send` helpers included (`pnpm size`; its modules, `tests/unit/program/run-boundaries.core.test.ts`); a plan's keys are a wire format, protected from the build's mangling (`tests/package/program-run-smoke.mjs`) |
| Change what a program compiles | `src/program/` (`define.ts` the call, its `{ input, server }` parameters and its refusals, `input.ts` how one of them is declared, as text or as an object, its `default` included (judged by the runner's own `admitSlot`, and kept in the plan's slot), `token.ts` an input's place judged by the operation's own schemas, `queries.ts` the read compiler over tokens, `samples.ts` how a column's value travels, `statement.ts` binds, choices and fragments, `compile.ts` the plan, `compact.ts` the short forms its slots, domains, shapes and scopes take on the wire, which `run.ts` writes out once a plan; `step.ts` what a step passes on, `payload.ts` a write's rows admitted and what each call generates, `write.ts` the engine's writes as statements, `script.ts` their order, guards and references; `extension.ts` which extensions a plan holds and what their rules read of the server; `fingerprint.ts` the hashes a stored plan is compared by, `check.ts` that comparison; entry `viborm/program`) | No rule of a value, an operator or a dialect is stated again: the library's lowering runs on sample values and its answer is read. The engine knows no program: its seams are `protected` members of `SqlQueries` and `Writer`, `Store.pr`, which answers at once where nothing is read or computed, and schemas that keep a value node. What a plan cannot hold is refused when it is defined, never at a call. A read is proven by the shared corpus (`tests/fixtures/program-read/`), answered alike by the client, the program and its JSON plan in a process without VibORM (`tests/providers/*/*-program-read.test.ts`, after `pnpm package:build`); a write by `tests/fixtures/program-write/`, whose cases also leave the same rows (`*-program-write.test.ts`). A step names values of an earlier one by references kept in the database (`src/adapters/shared/program-batch.ts`), never by a second round trip. A client's extensions are held only where all they do is in the statement (`permissions`, `softDelete`, `defaultOmit`, `defaults`): a handler says so with `static`, and any other is refused by `define`; a static one that reads an input or a bound value, or sets an argument, is refused too. A step that reads a row holds it only where a step writes its table. What `$as` binds, and what is declared under `server`, come in the server's argument, never among the inputs: the two are separate sets of names (`tests/fixtures/program-extensions/`, `*-program-extensions.test.ts`) |
| Change VibORM Studio | `packages/studio/` (`@viborm/studio`: `src/` server, API, config discovery and watching; `ui/` Svelte app) | Reads and writes only through the loaded client; bundles VibORM internals from `src/`, so its version follows `viborm`'s; no `viborm` source imports it (`packages/studio/test/studio-boundary.core.test.ts`) |

Studio's project store keeps `views`, `queries`, and `layout` independently in
one file. Saved views and queries share `ui/src/lib/saved-items.svelte.ts` for
loading, browser migration, and ordered persistence; their content and actions
remain in their respective collection classes. Saved query URLs use `/query/<id>`.
`ui/src/router.ts` owns typed routes and link/navigation helpers through
`sv-router`. `App.svelte` is the persistent layout; route pages read its
project state through `lib/studio-context.ts`. API and event URLs are root-relative.
`lib/legacy-url.ts` upgrades old hash bookmarks before the router mounts.
Query code is one read call parsed by `src/query-code.ts` into the existing
model/operation/args API; never evaluate it as JavaScript. Code runs explicitly,
and saved queries retain their source. The builder keeps its automatic reads.
The builder's `lib/query-builder.ts` owns the saved projection tree and its
translation to client arguments; retain legacy relation-name strings as all-column
selections. `SelectionEditor.svelte` navigates that finite tree, including independent
polymorphic target selections, without traversing the schema's cyclic graph.

---

## Invisible Knowledge (Things Code Doesn't Show)

### Why `" vibInferred"` uses a space prefix
The branded type key is `" vibInferred"` (with space). This prevents collision with any real property name while remaining a valid string key. Using `Symbol()` was tried first but broke type inference across module boundaries.

### Why operation schemas are registry-cached
Operation schemas need full model graph context, especially for nested relation inputs that omit parent-derived foreign keys. `SchemaRegistry` caches model schemas by `Model` object so circular relation thunks resolve lazily without rebuilding schemas per operation.

### Why we don't use `schema.infer`
Early versions used Zod-style `.infer`. With complex nested schemas, TypeScript took 10+ seconds to resolve types. The branded type approach with explicit `InferInput<T>` is O(1) lookup.

### Why adapters return `Sql` fragments, not strings
Sql fragments carry both the template string AND parameter values separately. This enables proper parameterization (prevents SQL injection) and composition (fragments can be nested).

### Why there's no `src/drivers/AGENTS.md`
The driver layer handles connection management and query execution. While there are many drivers (11: pglite, pg, postgres, neon-http, mysql2, planetscale, sqlite3, libsql, d1, bun-sqlite, bun-sql), they follow a consistent pattern. Most complexity lives in adapters (SQL generation) and query-engine (structure).

When a secondary driver failure occurs while a primary failure is already
propagating, `src/drivers/shared/suppressed-failure.ts` is the one evidence
owner. It preserves the primary value and records ordered secondary failures;
do not add cleanup-specific or provider-specific side channels. Its WeakMap is
canonical. The optional non-enumerable debugger mirror is added only when the
primary does not already own that property name; caller-owned error state is
never overwritten.

The generic disconnect lifecycle discards its last transport handle only after
`closeClient()` succeeds. A rejected close removes that exact transport from
active client/initialization state and quarantines it for a later public
disconnect retry: connect and query work refuse with V1003 until cleanup
succeeds, because a provider may have made its handle unusable before rejecting.
No replacement transport is created while cleanup is unresolved.
Provider-specific listeners and retained failure state follow the same
proven-success boundary.

### Why some classes use `#private` and others TypeScript `private`
TypeScript `private` names survive minification as full property names; ES
`#private` names are mangled, which is what keeps the shipped bundle small. New
private members are `#private` by default. The exceptions are members whose
methods run with a receiver other than an instance the class constructed, which
`#private` refuses with a TypeError:

- `src/drivers/` and `src/migrations/`: a driver is delegated through
  `Object.create(driver)` (migration command views, pinned sessions).
- `src/sql/`: `Sql` copies cross the safe-raw inspection surfaces.
- `src/schema/scalars/`: builder methods are deliberately borrowable across
  kinds; schema validation, not a TypeError, refuses the result.

TypeScript also refuses `a?.#x`, so a member read through an optional chain
stays `private`. Tests observe behaviour, never a private member: a test that
patches a prototype method to count calls pins an implementation, not a
contract.

### Why OTel is dynamically imported
OpenTelemetry is an optional peer dependency. Most users don't need tracing. Dynamic `import()` with catch allows graceful degradation when `@opentelemetry/api` isn't installed.

---

## Common Pitfalls

| Mistake | Why it breaks | Fix |
|---------|---------------|-----|
| Hardcoded SQL in query-engine | Breaks MySQL/SQLite | Use `ctx.adapter.*` methods |
| Type assertions (`as`) | Hides type mismatches | Let types flow naturally |
| Forgot `Scalar` union update | New scalar type invisible to models | Update `src/schema/scalars/base.ts` |
| Module-level mutable state | Breaks serverless (Cloudflare) | Use function-scoped or context state |
| Eager operation schema building | Rebuilds schemas on every operation and loses graph context | Use `SchemaRegistry` and `v.lazy` |
| Direct model reference in relation | ReferenceError at runtime | Use thunk `() => model` |
| Recreating objects in hot paths | Performance degradation | Cache in constructor, reuse instances |
| Spread operator on large arrays | Stack overflow | Use `for...of` loops instead |
| Paginated APIs without cursor loop | Incomplete data (e.g., KV list) | Always loop with cursor until complete |
| Schema/type definition mismatch | Runtime validation differs from types | Keep type definitions and runtime schema in sync |
| Blocking background operations | Slow response times | Move locks/checks inside async callbacks |
| Fire-and-forget without error handling | Silent failures | Add `.catch()` with logging |
| DX claim pinned through an internal type alias | The alias is typed, the call site is not | Probe through the public API (see below) |
| Inferred return on a driver `createClient` wrapper | The language service repeatedly expands the full generic client during query completion | Declare the wrapper's `VibORMClient<C & { driver: D }>` return type explicitly |

---

## Testing a DX Claim: Probe Through the Public Surface

Every claim about what the **editor** does — "this completes", "this key is
checked", "a typo here is caught" — is pinned by probes that enter through the
**public API, spelled exactly as a user spells it**, with a **typo probe at every
nesting level**. A probe that names an internal type alias types the alias, not
the call, and does not count.

```typescript
// ❌ BAD: types the alias. Says nothing about what a caller writes.
type Cfg = ClientOmitConfig<typeof schema>;
expectTypeOf<Cfg>().toMatchTypeOf<{ user: { passwordHash?: true } }>();

// ❌ ALSO BAD: enters the public API, but the typo is ALONE — this is red even
// on a completely unkeyed surface, because of weak-type detection (below).
const _typoAlone = () =>
  defaultOmit<typeof schema>()({
    // @ts-expect-error - "passwordHsh" is not a field of user
    user: { passwordHsh: true },
  });

// ✅ GOOD: public API, and the typo sits beside a key that IS real
const _typoBesideReal = () =>
  defaultOmit<typeof schema>()({
    // @ts-expect-error - "passwordHsh" is refused next to the real one
    user: { passwordHash: true, passwordHsh: true },
  });
```

**Why this exists:** the retired built-in omit configuration shipped this gap
twice. The same evidence now enters through `defaultOmit()`, the current public
owner. Both times the RESULT types were already right; only the type contextual
to the literal being written was wrong, which no result-shape assertion can see.

Three rules follow. The third one invalidated the first version of this section,
which is why it is stated first now.

1. **Put the typo BESIDE A REAL KEY. A typo alone proves nothing.** Every config
   bag and every query clause here is a **weak type** — all properties optional —
   and TypeScript refuses an object that shares *no* property with a weak type.
   So `omit: { user: { passwordHsh: true } }` and `where: { ttitle: "x" }` are
   red on a *completely unkeyed* surface: what rejected them was that rule, not
   this codebase's types. Add one correct key and the rule stops applying. When
   this was measured, `defaultOmit()({ user: { passwordHash: true,
   passwordHsh: true } })` hid one of two secrets and compiled,
   `instrumentation({ tracing: true, loging: true })` started no logger and
   compiled, and `where: { title: "x", ttitle: "x" }`
   returned rows the caller never asked for and compiled — all three while a gate
   full of alone-probes was green. Write both: `…Alone` and `…BesideReal`. Only
   the second is evidence.
2. **A typo probe per nesting level.** `where` refusing a bad key says nothing
   about `where.title.contains`. Probe the operation keys, each clause, the
   operators inside a clause, and the same clauses one relation deeper. Levels
   that cannot be reached get pinned (below), not assumed.
3. **Refuse structurally, not by excess-property checking.** EPC needs a *fresh*
   object literal, so a config or options bag held in a variable sails through
   it; and a generic `O extends Options` is no guard either, because TypeScript
   silently **clamps** `O` to the constraint. Intersect
   `Record<Exclude<keyof Given, keyof Allowed>, never>` into the parameter — see
   `UnknownOmitKeys` / `ExactOptions` (`src/schema/model/model.ts`),
   `NoExtraConfigKeys` / `NoExtraNestedConfigKeys` (`src/client/client.ts`),
   `NoExtraOperationKeys` (`src/client/types.ts`) and `ExactPushOptions`
   (`src/migrations/push/index.ts`). Probe both fresh and non-fresh.

**Pin what you cannot key, with the number that stopped you.** Some levels are
genuinely out of reach, and the gate records each one as a *misspelled call that
compiles* — no `@ts-expect-error`, so the day it becomes reachable the line goes
red and someone deletes the pin. A pin is only honest with its obstacle attached:
guarding every query clause crashes tsc 5.8.3 outright; naming `data` turns six
estate sites into TS2589 and takes the type-check from 34s to 172s; keying
`.references()` through the relation getter was measured at 123 estate errors.
"We could not" is a claim like any other — measure it.

The gate lives in `tests/types/client/contextual-typing-gate.core.types.ts`. It is enforced
by `pnpm test:types`, not by a runtime assertion: a `@ts-expect-error` that stops
being an error is itself an error (TS2578), so a regression that re-opens a
surface turns the type-check red.

## One guard per invariant — redundant defense is BANNED

A check whose only unique coverage is a scenario some other check already fails
loudly on is not safety, it is noise that must be read, maintained, and audited
forever. Maintainer rule (2026-07-29): **do not write it**. Before adding any
guard or assertion, name the failure it alone catches; if you cannot, it does
not go in. This applies to runtime asserts duplicating type-level pins, to
in-engine shape checks duplicating the parse boundary (already a gate), and to
"belt and suspenders" test assertions beside a falsifying pin.

Case studies, both audited out of this codebase: `assertScalarOnlyFilter`
duplicated the validation schema's own rejection and was reachable only by the
test written to reach it (deleted, commit `78f3a0c`); an `Object.keys(ref)`
runtime assertion duplicated the `keyof AnyFieldRef` type pin whose failure
already guards the same invariant (removed before merge, PR #18). The house
discipline is one guard per invariant, in the invariant's single home, with a
falsification proving THAT guard fires — not two guards half-trusted.

Shared representation predicates live in `src/validation/value-guards.ts`.
Reuse `isRecord`, `isString`, `isFunction`, `isNumber`, `isBoolean`, `isBigInt`,
`isDate`, and `isUint8Array` instead of recreating their exact checks. Both are
realm-independent: `isDate` proves `[[DateValue]]` for every object through
`Date.prototype.getTime`, while `isUint8Array` uses the built-in typed
array tag accessor, so foreign-realm natives pass and `Symbol.toStringTag`
spoofs fail. After `isDate` admits a value, read its instant and ISO form only
through the corresponding `Date.prototype` intrinsics; its instance methods
remain caller-overridable. Blob admission reads intrinsic `buffer`,
`byteOffset`, and `byteLength` metadata through `%TypedArray%.prototype` and
re-views foreign-realm, subclassed, caller-owned custom-prototype, or
own-shadowed values. An unshadowed value on the exact local
`Uint8Array.prototype` or captured local Node Buffer prototype is already a
trusted runtime boundary, so it keeps its identity and prototype. Public
metadata agreement is never proof because a stateful prototype can lie on a
later driver read. These predicates belong at ADMISSION boundaries, which
normalize an admitted value to a trustworthy local one (`blob.ts` re-views,
`iso.ts` emits ISO text); past that
boundary every value is local, so an interior `instanceof Date` /
`instanceof Uint8Array` is the intended check, not an unconverted call site. Keep stronger boundary
rules local to their semantic owner, such as hostile diagnostic reads,
plain-prototype checks, finite/integer checks, promise-like values, and JSON
records.

Runtime validation failures use `ValidationError.source` to name their owning
boundary. Operation failures keep V4001 and Prisma P2009. Registry,
schema-builder, and JSON Schema failures use V4002 without a Prisma equivalent.
No raw `Error` may escape `src/validation`; Standard Schema validators return
issues, and `SchemaRegistry` translates thrown external-validator failures.

---

## Build/Test Commands

```bash
# Development
# A TS consumer config with extensionless imports needs a TS runtime:
# bun --bun viborm push (force Bun past the CLI's Node shebang), or
# npx tsx node_modules/.bin/viborm push. Plain Node is not that loader.
pnpm build               # Complete typecheck, one native program; compiles nothing
pnpm package:build       # tsdown - actual package build (dist output)
pnpm test:types          # COMPLETE typecheck: every file the root tsconfig intends, one native TS 7 program
pnpm test                # test:types then test:core - the trusted gate, budgeted under five minutes
pnpm test:core           # All core runtime projects
pnpm test:all            # Core, extended-local, local providers, optional Bun, local D1, and package checks
pnpm test:all --ci-local # CI partition: extended-local and local providers; sibling CI jobs own types/core/package/Bun/D1
pnpm test:coverage       # Sequential subsystem shards, merged global report, and working-tree metadata
# CI splits the same work: run-coverage.mjs shard <id,...> per runner, then run-coverage.mjs merge

# Ten subsystems hold 100% statements, branches, functions and lines.
pnpm test:coverage:public # Public root surface; 100% in all four metrics
pnpm test:coverage:schema # Whole schema subsystem; 100% in all four metrics
pnpm test:coverage:validation # Validation subsystem; 100% in all four metrics
pnpm test:coverage:sql   # SQL subsystem; 100% in all four metrics
pnpm test:coverage:instrumentation # Instrumentation subsystem; 100% in all four metrics
pnpm test:coverage:extensions # Extension subsystem; 100% in all four metrics
pnpm test:coverage:adapters # Adapter subsystem; 100% in all four metrics
pnpm test:coverage:cli   # CLI subsystem; 100% in all four metrics
pnpm test:coverage:better-auth # Better Auth adapter (`viborm/better-auth`); 100% in all four metrics
pnpm test:coverage:program # Programs and their runner (`viborm/program`, `viborm/program/run`); 100% in all four metrics

# The other six are APPROVED EXCEPTIONS below 100 and do NOT share one number.
# The floors below are statements / branches / functions / lines exactly as
# scripts/coverage-policy.mjs enforces them, each with its measured evidence
# recorded beside it there.
pnpm test:coverage:query-engine-core # 87 / 91 / 90 / 87 - the whole engine is in scope, measured by its own deterministic test tree (coverage-raptor3) beside the contract layers
pnpm test:coverage:drivers # 96 / 92.5 / 96 / 96 - per-provider index.ts needs a live connection this lane must not open
pnpm test:coverage:client # 96 / 94 / 96 / 96 - `default:` arms over closed unions, and functions with no public caller
pnpm test:coverage:errors # 100 / 99 / 100 / 100 - Vitest 4 counts branch arms Vitest 3 did not (Arnaud, 2026-11-09)
pnpm test:coverage:cache # 98 / 97.5 / 98 / 98 - the same Vitest 4 re-measure (Arnaud, 2026-11-09)
pnpm test:coverage:migrations # 97 / 97.3 / 98 / 97 - 30 unreachable defensive branches in serializer.ts and graph.ts
pnpm test:coverage:policy # Static ownership and bounded-runner policy tests
pnpm test:package        # Build once and validate every declared export
pnpm test:providers      # Docker and hosted projects only; missing environment values skip visibly
pnpm test:watch          # Core projects only
pnpm test:ui             # Core projects in the Vitest UI

# Fast layer feedback: one command per `layer-*` project in
# vitest.workspace.ts. Projects follow the architectural taxonomy in
# tests/contracts/contract.ts, with two engine commands because the runtime
# core is split into a read half and a write half.
# Each runs its runtime sentinels, then its compile-only probes, inside a single
# 30 second wall budget covering both stages - except test:layer:client, which
# holds an explicit 45 second exception. Type probes use the same native
# TypeScript compiler as test:types, single-threaded with a 1200 MiB Go GC
# target inside the unchanged 1536 MiB process-group RSS ceiling. Client keeps
# its source-size shards and wall exception; scripts/run-layer-core.mjs records
# why they were introduced. Runtime tests retain their 768 MiB Node heap.
# Package consumer checks separately retain TypeScript 5.9, 6 and 7 coverage.
# test:layer:write-engine has no type stage of its own and prints that it was
# skipped: the write engine's compile-only probes live in the query-engine type
# core, so tests/types/write-engine/ deliberately does not exist.
pnpm test:layer:validation
pnpm test:layer:scalars
pnpm test:layer:operation-schemas
pnpm test:layer:relations
pnpm test:layer:schema-validation
pnpm test:layer:schema-json
pnpm test:layer:query-engine
pnpm test:layer:write-engine
pnpm test:layer:adapters
pnpm test:layer:drivers
pnpm test:layer:client   # 45 seconds; every other layer has 30
pnpm test:layer:cache
pnpm test:layer:instrumentation
pnpm test:layer:migrations
pnpm test:layer:permissions
pnpm test:layer:better-auth
pnpm test:layer:program

# Operation-pipeline performance evidence
pnpm bench:operation-pipeline
pnpm bench:operation-pipeline:check
pnpm bench:operation-pipeline:describe
pnpm bench:operation-pipeline:diagnostic # Fast directional tuning only; never keep evidence

# Large selections must use the package scripts. Vitest runs one file at a time
# with a 768 MB heap. Coverage orchestration and report merging also use a 768 MB
# Node heap. Complete TypeScript checking is ONE program over the root tsconfig
# under the native TypeScript 7 compiler (scripts/run-typecheck.mjs), not shards.
# Its Go collection target is 6 GiB, leaving room for the complete linked
# graph. The 300 s and 8192 MiB detectors remain unchanged.
# Every child process group has a 1536 MiB sampled RSS ceiling, with exactly TWO
# allowlisted departures: 2560 MiB for an isolated live-PGlite provider stage,
# and 8192 MiB for that whole-estate native typecheck (measured 5342 MiB).
# That ceiling is a RUNAWAY DETECTOR, not a budget. PGlite grows into available
# headroom and never returns its Wasm heap on close, so a bar set just above the
# largest observed file is circular - an earlier 1792, taken as "just above the
# 1747 maximum", was sampled under a 1536 cap and three files then broke it.
# Measured basis - floor 1294 MiB for one instance running a single SELECT; a
# real single-database test 1420-1460; a file holding several 1600-1910; the leak
# this exists to catch, 3700+ with 344 live databases. The allowance is attached
# to those stages; it is not a knob.
# `--rss-limit-mb` can only lower a ceiling, never raise one, so generic tests,
# typechecks, coverage, package work, SQLite, LibSQL and non-PGlite benchmarks all
# stay at 1536.
# Launchers verify whole-group teardown before they return.
```

Query and write core admission is fail-closed in
`scripts/query-engine-test-manifest.mjs`. Every architecture, query, and write
`.core.test.ts` file appears exactly once; the coverage policy rejects missing
or duplicate assignments. Do not replace this manifest with recursive globs,
because a filename suffix does not prove that a future fixture is provider-free.
Both halves of the engine are fast layers, not coverage-only lanes:
`layer-query-engine` executes `QUERY_ENGINE_CORE_TESTS` (78 files) and
`layer-write-engine` executes `WRITE_ENGINE_CORE_TESTS` (56 files), so
`pnpm test:core` and `pnpm test:all` run both. The `coverage-write-engine-core`
project re-reads those same 56 write files only so the query-core report can
merge them; it is not their only home.

A qualification gate enumerates a Vitest project BY THE PROJECT, never by a
shell glob over the directory its files usually live in. `vitest.workspace.ts`
owns what a project registers, and `node scripts/closure-final-inventory.mjs`
expands those include patterns against the test tree: `providers` prints each
provider project's registered file list, `plan` prints every gate stage with
its files, and `credential-free` prints the unkeyed file stages. The final
local closure's gate globbed `tests/providers/docker/mysql2*.test.ts` plus
`tests/unit/migrations/mysql*docker*.test.ts`, ran eleven of `provider-mysql2`'s
thirteen registered files and reported the number as the project's; the two
files whose names matched neither spelling were simply absent. The command also
lists test files no project registers, so a witness placed outside every
include pattern is visible instead of quietly unrun, and it prints the
symmetric omission beside it: per project, which stages cover its registered
files and how many no enumerated stage covers — a file a project DOES register
and no stage runs is exactly how the eleven-of-thirteen lane passed. The registered list and the unregistered list are pinned by
`tests/contracts/architecture/gate-inventory-census.core.test.ts`; the
stage-coverage reading is printed by the command and asserted by no cell. A stage's
reported `Tests`
total is executed cells across PROJECT EXECUTIONS — a file registered in two
projects executes twice — and is not a count of distinct declared cases.

Raptor 3 fixed public contracts and harness falsifiers have one explicit
admission owner, `scripts/raptor3-manifest.mjs`, and their own `raptor3` Vitest
project. `pnpm test:all` runs that fixed lane once; it clears replay/specimen
environment selectors so they cannot replace the required tests. These tests
open real in-process SQLite and do not belong in a provider-free core layer.
`pnpm test:raptor3` additionally runs the fixed old-versus-old campaign with
100 schedule IDs per profile and three replays per saved run. The public replay
command is `node scripts/run-raptor3.mjs replay <corpus.json>`; saved files must
match the executed source/runtime identity. A passing contract command is not
the complete milestone or a candidate adoption decision: size, benchmark and
provider obligations remain in the central implementation plan. The separate
command-boundary falsifiers run with
`node scripts/run-node-safe.mjs 768 600000 scripts/raptor3-cli.test.mjs`.
`pnpm test:raptor3:compare` runs the bounded G1-01 private representation
comparison on the same fixed scenarios. It has its own explicit file list in
the existing manifest/project and is also admitted once by `test:all`. The
scenario invocation optionally accepts a private engine factory; fixture-owned
raw-state/default/error assertions remain independent, and exact event replay
is within a candidate rather than across representations. Cross-engine error
comparison may rename only an outer observed error's own valid correlation ID;
causes and every other outcome/state/default field remain exact. This comparison is
not the full G1 milestone or a public engine selector. The central plan owns
the experimental and adoption gates; `src/query-engine/raptor3/AGENTS.md` owns
the candidate's local boundaries.
`pnpm test:raptor3:contracts` runs the selected command engine's expanded fixed
SQLite contracts. `pnpm test:raptor3:generated` runs independent generated smoke
cases and shrinking/fault falsifiers. `pnpm test:raptor3:seeds` runs the explicit
1,000-seed SQLite campaign as ten serial children, each with 100 distinct seeds,
both transport profiles, exact case receipts and three candidate replays. This
is real-provider boundary DST (lane B), not the separate transport simulator.
`pnpm test:raptor3:transport` runs the explicit-response transport fixtures
(lane A); `pnpm test:raptor3:transport:seeds` runs their own ten bounded
100-seed children. The two profiles distinguish a successful response from an
ordered commit acknowledgement. Their driver never evaluates SQL or invents a
reply: fixtures supply each result, queued operations are released by the seeded
recorder, and the oracle checks exact physical parameters as well as public
outcomes and progress. Both actors must actually be pending before the first
release. These models are not claims about named hosted drivers or SQL truth.
The same replay format records the candidate and any deliberate world specimen;
replaying a known-bad specimen must reproduce its named property failure.
Subsequent operations' outcomes are compared alongside final raw state.
The `raptor3-provider` project uses the existing PGlite schema-family fixture and
isolated live-provider stage. Ordinary Raptor 3 limits remain unchanged. The full
seed campaign is an explicit command, not another copy inside `test:all`.
Cleanup evidence separates the protected transaction boundary's ordered native
aggregate from the public error boundary's deliberate cause redaction. The
rollback witness rejects only after a real successful rollback and records both
boundaries through the same replay protocol. Never change disclosure policy to
make a harness assertion pass. An interactive lifecycle aggregate first passes
its complete independent oracle, including ordering and shared correlation;
only then may its two actual lifecycle errors be compared individually through
the existing outer-error rule. This does not authorize recursive normalization
of opaque causes. Recorder snapshots use the existing lossless value codec,
preserving null-prototype metadata; the first replay fault remains authoritative.
`benchmarks/operation-pipeline-evidence.mjs` owns the shared lossless value codec
for replay and measured benchmark reports. Measured worker/report JSON uses the
explicit `viborm-evidence-v1` envelope in both strict and semantic modes; decode
it with `parseEvidenceReport` before reading metrics. Metadata-only control
output stays plain JSON. Replay owns its record-level admission, while the codec
owns value transport. Do not stringify native values or use a digest as an
exact comparison. Transport regression runs through the existing bounded Node
launcher with `benchmarks/operation-pipeline-transport.test.mjs`.

Cache coverage admits every cache core file plus its four deterministic public
client contracts and rejects resource-owning provider imports. Migration
coverage uses `scripts/migration-test-manifest.mjs` for deterministic core and
selected local extended contracts; its policy gate rejects omissions and live
PGlite ownership. Client coverage uses `scripts/client-test-manifest.mjs` for
its core and audited deterministic extended contracts. The focused write report
measures those 56 core files plus one audited contract that swaps the Neon
transport for an in-process fake - 57 provider-free files. It is a subset by
design: `tests/contracts/engine/write/` holds 194 `*.test.ts` suites today, and
the 138 it leaves out are live-provider bound and run in `pnpm test:all`. That
exclusion, not absent tests, is why the write lane's floors are an approved
exception; re-derive both counts from the manifest and the directory rather than
trusting the figures written here. Driver coverage uses
`scripts/driver-test-manifest.mjs`, which admits five audited SQLite-backed
contracts and the local SQLite3 and LibSQL suites and gives each of them its own
declared process. No focused subsystem executes against a PGlite database;
`test:all` remains the exhaustive local owner for PGlite behavior. All run
through dedicated coverage projects.
Core layer projects use no network, Docker service, hosted credential, or live
provider process. Keep provider-backed evidence in the extended or provider
estate and use deterministic recording drivers for core contracts.
Exactly two core estates hold a named exception. `tests/contracts/drivers`
names every core contract that reaches a provider resource and gives each its
own process. `tests/unit/migrations` names five core contracts that open an
in-process `better-sqlite3` `:memory:` database and nothing else -
`control-bootstrap`, `read-only-tracking`, `v1-apply`, `v1-operators`, and
`v1-push` - because the authenticated control table, marker arrival, read-only
control presence, and consent staleness they own are observations of live
database state, plus two that name a provider module without opening a
database. `scripts/coverage-policy.test.mjs` holds both lists
and fails on an unnamed offender, a stale name, or a named SQLite file that
adds a second engine, a file-backed `dataDir`, or a host resource. Do not widen
either list to avoid writing a recording driver.

The coverage runner executes subsystems sequentially. A subsystem with an
explicit curated test list uses one bounded project invocation unless its
manifest declares fixed chunks or explicit groups; all parts run sequentially
and are merged only after each process exits. A multi-project subsystem runs each
project once in sequence and merges its parts. Focused reports are written to
`coverage/<subsystem>/index.html`. The global command replaces
`coverage/index.html` and records `HEAD`, whether the working tree was dirty,
the thresholds, and visible waivers in `coverage/metadata.json`. Waived source
remains in the denominator.

## Release Ownership

[`RELEASING.md`](RELEASING.md) is the one maintainer runbook for npm and GitHub
publication. The `Release` workflow on protected `main` is the sole publication
owner: it builds one tarball, tests those exact bytes, publishes them through
npm OIDC with automatic provenance, verifies registry integrity and that
provenance, and only then creates the matching immutable GitHub tag and release.
Source tests and providers are qualified once by the latest successful
`CI` push run on the exact release main SHA or, while that run is absent or
pending, by the latest successful `pull_request` run of the single PR merged as
that commit when its head has the same Git tree and descends from the commit's
first parent. `scripts/release-ci.mjs` verifies all fifteen CI jobs (matrix
legs counted) in the latest attempt, refuses a push run whose latest attempt
failed, and rechecks before npm publication; release jobs must not duplicate
that estate or accept any other proof. Coverage is not part of that proof: it
runs after merge in its own workflow and a release never waits for it.
Release-specific documentation and exact-tarball checks remain mandatory.
Release and CI checkouts are shallow and sparse. CI excludes only the historical
`docs/architecture/raptor3-evidence/` receipt archive, not live docs or architecture
plans. The relation-language census uses the same archival boundary. Quality
checks fetch only their comparison commit and materialize all changed files,
including changed receipts, before linting. The required CI jobs still
own the complete live test estate; `test:all --ci-local` removes only the five
stages already owned by sibling jobs. Default local `test:all` stays exhaustive.

CI shape (`.github/workflows/`):

- `ci.yml` (pull requests and pushes to `main`; required, and the release
  proof): `Types, format, and docs` (which also runs `test:coverage:policy`
  and the CI stage-ownership test), `Core tests`, `Package contract (Node
  22.12.0)` and `(Node 24)`, `PostgreSQL and MySQL providers`, `Bun and D1
  providers`, and the Local providers matrix: `Local providers (Raptor 3
  fixed)` runs the fixed Raptor stage alone, and `Local providers (shard N/8)`
  runs `test:all --ci-local --shard=N/8` for N = 1..8. Every leg is its own
  runner, so no stage shares CPU with a sibling; shards exclude the
  serial-owned stage, and round-robin selection preserves every remaining stage
  and its resource bounds. Each leg remains sequential and must prove
  process-group teardown. The deterministic Raptor 3 tree that neither the
  fixed stage nor extended-local runs (`RAPTOR3_DETERMINISTIC_REMAINDER_TESTS`,
  derived) is its own uninstrumented stage, because pull requests used to
  execute it only inside coverage.
- `coverage.yml` (nightly and manual only; never on a pull request or a push,
  never awaited by a release): `Coverage (<group>)` legs run
  `scripts/run-coverage.mjs shard <subsystem,...>` with each subsystem's own
  thresholds, and `Coverage gates` merges the uploaded shards with
  `scripts/run-coverage.mjs merge`, re-checking every subsystem and failing on
  a missing shard. Locally, `pnpm test:coverage` still does both in one run.
- `perf-timings.yml` (nightly, manual; non-blocking): absolute wall-clock
  budgets. Tests import `expectWithinTimingBudget` from
  `tests/fixtures/perf-timings.ts`, which asserts only under
  `VIBORM_PERF_TIMINGS=1`; everywhere else the measured operations and their
  behaviour and statement-count assertions still run. Deadline contracts (an
  operation that must end within its configured wait) are behaviour, not
  timings, and stay in the PR gate. `scripts/credential-free-ci.test.mjs`
  requires every file importing the helper to run in this workflow.
Never publish from a worktree, use an
`NPM_TOKEN`, rebuild between testing and publication, or create the version tag
by hand.

For V1, `1.0.0-rc.N` publishes under `next` and stable `1.0.0` publishes under
`latest`; all other prerelease spellings are refused. A release-required
provider that does not execute is a failed gate, not a skip. A preview or
conditional provider can remain non-blocking only when the public support table
states the same limitation.

Operation-pipeline comparisons use explicit clean worktrees at explicit
commits. Declare the exact workload, stage, mode, and target metric before the
run. Collect five alternating samples per side in fresh processes and accept a
target only when its improvement exceeds 2×MAD. Run coordinators sequentially;
do not overlap them with another benchmark, test, or TypeScript process.

Ordinary PGlite contracts use one `usePGliteSchemaFamily` per compatible schema
and substrate. The fixture pushes once, truncates tables between tests, and owns
disconnect. Fresh databases are reserved for DDL, lifecycle, destructive
schema, independently committed concurrency, staleness/race, and
rollback-isolation contracts. Never overlap a Vitest, layer, or TypeScript run;
the launchers enforce a workspace lock. Before taking that lock they inspect
the process table and refuse a stale workspace Vitest, TypeScript, tsdown, or
Vitest worker process. They fail closed when that preflight cannot be completed.
A stale or unreadable lock is never deleted automatically; first prove that no
verification process remains, then remove it explicitly. Bounded verification
fails closed on Windows until process-tree RSS enforcement and teardown can be
verified there.

A witness retained only to execute incidental implementation metadata for a
numeric coverage gate belongs at the bottom of its owning layer file under
`describe("coverage low value")`. It is not evidence for a behavioral contract
and must not be mixed into one.

---

## Code Style Essentials

### Path Aliases
`@schema`, `@client`, `@validation`, `@query-engine`, `@adapters`, `@drivers`, `@sql`, `@cache`, `@instrumentation`

### Naming Conventions
- Scalar factories: lowercase (`string()`, `int()`)
- Scalar classes: PascalCase + Scalar (`StringScalar`, `IntScalar`)
- Types: PascalCase (`ScalarState`, `ModelState`)

### Internal API: `["~"]` Symbol
```typescript
scalar["~"].state         // ScalarState - configuration object
scalar["~"].state.base    // Base scalar schema
schemaRegistry.proxy.user.core.where // Operation schema for this model
relation["~"].state.getter // Thunk to target model
```

---

## Example: Full Type Flow

```typescript
import { s } from "viborm";

// 1. Define schema (L2-L4)
const user = s.model({
  id: s.string().id().ulid(),
  email: s.string().unique(),
  posts: s.toMany(() => post),
});

const post = s.model({
  id: s.string().id().ulid(),
  authorId: s.string(),
  author: s.toOne(() => user).fields("authorId").references("id"),
});

// 2. Query with full type safety (L9 → L6 → L7 → L8)
const users = await orm.user.findMany({
  where: { email: { contains: "@company.com" } },  // ← Typed!
  include: { posts: { where: { published: true } } }  // ← Typed!
});
// users: Array<{ id: string; email: string; posts: Post[] }>  ← Inferred!
```
