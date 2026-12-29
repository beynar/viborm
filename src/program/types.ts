/**
 * The compiled plan: everything a program needs at run time, as JSON.
 *
 * A plan crosses `JSON.stringify` and `JSON.parse` unchanged, so it can be
 * built in one place and run in another. Its keys are therefore a wire format:
 * {@link CompiledPlan.v} is the only version an executor reads.
 */
import type { ConditionTest } from "@adapters/shared/condition-holds";
import type { WireScalarSpec } from "@adapters/shared/wire-encode";
import type {
  DecodeProfile,
  Leaf,
  Shape,
} from "@query-engine/raptor3/shared/decoder";
import type { DecimalDescriptor } from "@validation/primitives/decimal-codec";
import type {
  IdentifierColumn,
  IdFormat,
  IdRepresentation,
} from "@validation/primitives/id-codec";

/** The transport a plan was compiled for: D1 speaks SQLite and binds less. */
export type ProgramTarget = "pg" | "sqlite" | "d1" | "mysql";

export interface SendQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface SendResult {
  readonly rows: readonly Record<string, unknown>[];
  /** As the client says it, which may be nothing or null. */
  readonly rowCount?: number | null;
}

/** Sends a program's statements, several as one transaction, and answers each in order. */
export type Send = (
  batch: readonly SendQuery[]
) => Promise<readonly SendResult[]>;

/** A constant parameter; what JSON has no value for is tagged. */
export type PlanConst =
  | string
  | number
  | boolean
  | null
  | readonly PlanConst[]
  /** Its decimal digits. */
  | { readonly $t: "bigint"; readonly v: string }
  /** Its bytes in lowercase hexadecimal. */
  | { readonly $t: "bytes"; readonly v: string }
  /** Its ISO instant. */
  | { readonly $t: "date"; readonly v: string }
  /** A document already serialized; it is sent as that text. */
  | { readonly $t: "json"; readonly v: string }
  /** A canonical GeoPoint `[longitude, latitude]`. */
  | { readonly $t: "point"; readonly v: readonly [number, number] };

export type InputKind =
  | "string"
  | "int"
  | "number"
  | "boolean"
  | "bigint"
  | "decimal"
  | "datetime"
  | "date"
  | "time"
  | "blob"
  | "json"
  | "point"
  | "vector"
  | "enum"
  | "order"
  /** A flat list of structured rows, for `each()` in `createMany`. */
  | "rows"
  /** Of a server's value alone: that it is there, and its members read apart. */
  | "object";

export type PlanDecimal = readonly [precision: number, scale: number];

/** An identifier's column; an empty `prefix` is none, `length` is a `nanoid`'s. */
export type PlanId = readonly [
  format: IdFormat,
  representation: IdRepresentation,
  prefix?: string,
  length?: number,
];

/** The domain of a column, wherever a plan states one. */
export interface PlanDomain {
  /** Always present on a `decimal`. */
  readonly decimal?: PlanDecimal;
  /** Of a `string` that is an identifier. */
  readonly id?: PlanId;
  /** Fixed dimension of a `vector`. */
  readonly dimension?: number;
  /** Native PostgreSQL storage of a `vector` (`"vector"` or `"halfvec"`). */
  readonly vectorStorage?: "vector" | "halfvec";
}

/** `T`, its domain as a plan states it. */
type OnWire<T> = Omit<T, keyof PlanDomain> & PlanDomain;

/** How a parameter travels. A `dateTime` left out is `"text"`. */
export type PlanWireSpec = OnWire<WireScalarSpec>;

/** What a slot says, beside its name. */
interface SlotFacts extends PlanDomain {
  readonly type: InputKind;
  readonly list?: true;
  readonly optional?: true;
  readonly nullable?: true;
  readonly nonNegative?: true;
  /** What a column is divided by. */
  readonly nonZero?: true;
  /** Always present on an `enum`. */
  readonly enumValues?: readonly string[];
  /** The only keys an `object` may have, where its schema admits no other. */
  readonly keys?: readonly string[];
  /** The keys an `object` must have where it is given, and may be left out whole. */
  readonly required?: readonly string[];
  /** Ordered field slots when `type === "rows"`. */
  readonly fields?: readonly InputSlot[];
  /** Optional positive row-count cap when `type === "rows"`. */
  readonly max?: number;
  /** What stands for a value left out, as a caller would have passed it. */
  readonly default?: PlanConst;
}

/** A slot its type says all of: `"int?"`, `"string[]|null?"`, the marks in that order. */
type SlotTag = `${InputKind}${"[]" | ""}${"|null" | ""}${"?" | ""}`;
type PlainSlot = readonly [name: string, type: SlotTag];

/** One declared input: what the caller may pass, and the facts of the column it meets. */
export type InputSlot =
  | PlainSlot
  | (SlotFacts & {
      readonly name: string;
    });

/**
 * One value the server gives a call, never its caller: one declared under
 * `server`, or a member of an argument the client binds. Its name is where it
 * is in what the server gives, a dot between two keys.
 */
export type BoundSlot =
  | PlainSlot
  | (SlotFacts & {
      readonly name: string;
      /** Where it is, where a key has a dot of its own. */
      readonly path?: readonly string[];
    });

/**
 * A slot written out, its domain as the codecs take it: what a program is
 * compiled with, and what the runner reads a plan's slot as.
 */
export interface Slot
  extends Omit<
    SlotFacts,
    "decimal" | "id" | "list" | "optional" | "nullable" | "fields"
  > {
  readonly name: string;
  readonly list?: boolean;
  readonly optional?: boolean;
  readonly nullable?: boolean;
  readonly decimal?: DecimalDescriptor;
  readonly id?: IdentifierColumn;
  /** Expanded field slots when `type === "rows"`. */
  readonly fields?: readonly Slot[];
  /** The keys that lead to it in what the server gives, where they are not its name. */
  readonly path?: readonly string[];
}

/** What a call makes for itself: its own instant, or an identifier. */
export type GenKind =
  | "now"
  | "date"
  | "time"
  | "uuid"
  | "uuidv7"
  | "ulid"
  | "ksuid"
  | "nanoid";

/**
 * One parameter: the value `i` (an input's, then those of
 * {@link CompiledPlan.bound}) as the database is sent it, by its number alone
 * where it travels as its slot says; a constant; or what the call generates,
 * once however many statements bind it.
 */
export type PlanBind =
  | number
  | { readonly v: PlanConst }
  | {
      readonly i: number;
      /** How the value travels, where it is not the slot's own way. */
      readonly spec?: PlanWireSpec;
      /** The magnitude of a number: a negative `take` reads backwards. */
      readonly abs?: true;
      /** A list as PostgreSQL's array text, for `= ANY($1::type[])`. */
      readonly pgArray?: true;
    }
  | {
      /** Field `f` of the current row of `type: "rows"` slot `r`. */
      readonly r: number;
      readonly f: number;
      readonly spec?: PlanWireSpec;
      readonly pgArray?: true;
    }
  | {
      readonly g: GenKind;
      /** Per-row generator inside an `each()` series (distinct from call-level `{ g }`). */
      readonly row?: 1;
      readonly prefix?: string;
      /** Of a `nanoid`. */
      readonly length?: number;
      /** The column it meets, where its own kind does not say how it travels. */
      readonly spec?: PlanWireSpec;
    };

/**
 * One decision an input takes about the SQL; its answer names the branch a
 * {@link Fragment} takes: `"absent"` where its value is not given.
 */
export type PlanChoice =
  /**
   * Of one value: `p` answers `"present"`, `n` `"null"` or `"value"`, `e`
   * `"empty"` or `"nonEmpty"`, `s` (its sign) `"neg"` or `"pos"`, `o` the
   * direction of an order, and `m` a `point`'s meridian (`"a"` at ±180°, `"n"` otherwise).
   */
  | readonly ["p" | "n" | "e" | "s" | "o" | "m", number]
  /** `"t"` where the test of a value holds, `"f"` elsewhere: a null is not given. */
  | readonly ["c", number, ConditionTest]
  /** `"some"` when any of these values is given, or `"none"`. */
  | readonly ["a", ...number[]]
  /** The answers of these earlier choices, joined by commas. */
  | readonly ["t", ...number[]];

/** A piece of a statement. `p`, `i` and `e` are all positions in `plan.binds`. */
export type Fragment =
  | string
  /** One parameter. */
  | { readonly p: number }
  /** A non-negative integer written in the SQL: MySQL's `LIMIT` takes no parameter. */
  | { readonly i: number }
  /** A non-empty list, one parameter a member, each between the texts of `w`. */
  | { readonly e: number; readonly w?: readonly [string, string] }
  /** A single-quoted guard sentinel `'__viborm_assert__<offset + g>'`, shifted across `runMany`. */
  | { readonly g: number }
  /** The branch `choices[c]` answers; `b` states every answer. */
  | {
      readonly c: number;
      readonly b: Readonly<Record<string, readonly Fragment[]>>;
    }
  /** The dialect's true where `choices[t]` answers `"t"`, or its false. */
  | { readonly t: number }
  /** `y` where `choices[o]` answers `"present"`, or `n`: left out, the dialect's true. */
  | {
      readonly o: number;
      readonly y: readonly Fragment[];
      readonly n?: string;
    };

/** One condition guarding a conditional statement or answer arm: `chosen[choice] === expected`. */
export type PlanGuardCond = readonly [choice: number, expected: string];

export interface PlanConditionalStatement {
  readonly w?: readonly PlanGuardCond[];
  /** `1` = statement uses scratch refs; `2` = scratch setup/cleanup lifecycle. */
  readonly u?: 1 | 2;
  readonly s: readonly Fragment[];
}

export interface PlanRepeatedStatement {
  readonly w?: readonly PlanGuardCond[];
  /** Slot index of the `rows` input driving this statement. */
  readonly r: number;
  /** Prefix SQL emitted once at the start of each chunk. */
  readonly p: readonly Fragment[];
  /** First-row SQL emitted for row 0 of each chunk (PG judged `COALESCE`), else `t`. */
  readonly f?: readonly Fragment[];
  /** Row template SQL emitted per row. */
  readonly t: readonly Fragment[];
  /** Row separator (e.g. `", "` or `" UNION ALL "`). */
  readonly d: string;
  /** Suffix SQL emitted once at the end of each chunk. */
  readonly x: readonly Fragment[];
  /** Maximum bind parameters per chunk, when bounded by the driver. */
  readonly mp?: number;
  /** Maximum UTF-8 SQL bytes per chunk (D1 = 100_000). */
  readonly mb?: number;
  /** Single-chunk only: genuine self-reading create judge forbids multi-chunk split. */
  readonly sc?: 1;
}

export type PlanStatement =
  | readonly Fragment[]
  | PlanConditionalStatement
  | PlanRepeatedStatement;

export type GuardFailureKind =
  | "notFound"
  | "nestedWrite"
  | "query"
  | "forbidden"
  | "foreignKey";

/**
 * A statement that fails on purpose where what it asserts does not hold, and
 * the refusal its failure is. Its position in `plan.guards` is the number its
 * failure names (`indexedAssertion`).
 */
export interface PlanGuard {
  readonly statement: number;
  readonly model: string;
  readonly operation: string;
  readonly kind: GuardFailureKind;
  readonly message: string;
  readonly relation?: string;
  /** Why a write is `"forbidden"`, where its rule says so. */
  readonly reason?: string;
}

/**
 * A cell of a row: its type alone, marked as a slot's kind is, or all its
 * column says. A `dateTime` left out is `"text"`.
 */
export type PlanLeaf =
  | string
  | (OnWire<Omit<Leaf, "kind" | "scalar" | "nullable" | "enumValues">> & {
      readonly nullable?: boolean;
      readonly enumValues?: readonly string[];
    });

type ShapeOf<K extends Shape["kind"]> = Extract<Shape, { readonly kind: K }>;

/**
 * A {@link Shape} without its `kind`, which its keys tell: `fields` an object,
 * `recurrence` a recursive relation, `row` alone a collection, `arms` the
 * variants of a relation, and anything else is a leaf. The fields of a model
 * stand under `fields`, so none is taken for one of these.
 */
export type PlanShape =
  | PlanLeaf
  | (Omit<ShapeOf<"object">, "kind" | "fields"> & {
      readonly fields: Readonly<Record<string, PlanShape>>;
    })
  | (Pick<ShapeOf<"recursive">, "relation" | "recurrence"> & {
      readonly many?: boolean;
      readonly optional?: boolean;
      readonly row: PlanShape;
      readonly identity: readonly PlanLeaf[];
    })
  | (Pick<ShapeOf<"collection">, "reversed"> & { readonly row: PlanShape })
  | {
      readonly relation: string;
      readonly many?: boolean;
      readonly arms: Readonly<Record<string, PlanShape>>;
    };

/** What a single step answers: rows and how they are read, or how many. */
export type PlanLeafAnswer =
  | PlanRows
  | {
      readonly as: "count";
      /** The statement counted, the first where it is left out. */
      readonly step?: number;
      /** The rows the statement returned, or the count its client answers. */
      readonly count: "rows" | "rowCount";
    };

/** What answers the call: one step, nothing, an ordered composite, or branched cases. */
export type PlanAnswer =
  | PlanLeafAnswer
  | { readonly as: "void" }
  | {
      readonly as: "record";
      readonly entries: readonly (readonly [key: string, answer: PlanAnswer])[];
    }
  | { readonly as: "tuple"; readonly items: readonly PlanAnswer[] }
  | {
      readonly as: "cases";
      readonly arms: readonly (readonly [
        w: readonly PlanGuardCond[],
        answer: PlanAnswer,
      ])[];
    };

interface PlanRows {
  /** The statement whose rows they are, the first where it is left out. */
  readonly step?: number;
  /** Every row, the first, or one field of the first. */
  readonly as: "many" | "first" | "field";
  readonly shape: PlanShape;
  /** The field `as: "field"` answers. */
  readonly field?: string;
  /** No row is a `NOT_FOUND` of this operation. */
  readonly required?: { readonly model: string; readonly operation: string };
  /** The rows came backwards: always, or where this choice answered `"neg"`. */
  readonly reversed?: boolean | number;
  /** The answer where there is no row and none is required. */
  readonly empty?: null | 0 | false | Record<string, never>;
}

/** Database tables by the names their models map to, each once and sorted. */
export interface PlanTables {
  /** Those a statement reads, a rule's and a junction's among them. */
  readonly read: readonly string[];
  readonly write: readonly string[];
}

/** What tells a plan from another: SHA-256 hashes, in lowercase hexadecimal. */
export interface PlanFingerprint {
  /** Of what runs: every member of the plan but its fingerprint and `tables`. */
  readonly id: string;
  /** Of the models it touches: another model may change without it. */
  readonly schemaHash: string;
  /** Of what the extensions of its client say of those models. */
  readonly rulesHash: string;
}

/**
 * Every scope the server may give, and those each allows beside itself, where
 * the plan tests one of them.
 */
export type PlanScopes = readonly [
  known: readonly string[],
  implies?: Readonly<Record<string, readonly string[]>>,
];

/** What of a plan runs. A list left out is an empty one. */
export interface PlanBody<
  TInput = Record<string, unknown>,
  TResult = unknown,
  TBound = Record<string, unknown>,
> {
  readonly v: 1 | 2 | 3;
  /** It says the dialect too. */
  readonly target: ProgramTarget;
  /**
   * SQLite's `?NNN` placeholders, equal values sharing one: its client binds
   * them by position. Always so on `d1`, whose plan does not say it.
   */
  readonly numbered?: true;
  /** How rows are spelled, where it is not as the library's drivers read them. */
  readonly profile?: DecodeProfile;
  readonly inputs?: readonly InputSlot[];
  /** What the server gives, numbered after `inputs`. */
  readonly bound?: readonly BoundSlot[];
  readonly scopes?: PlanScopes;
  readonly binds?: readonly PlanBind[];
  readonly choices?: readonly PlanChoice[];
  readonly statements: readonly PlanStatement[];
  readonly guards?: readonly PlanGuard[];
  /** Conditional transaction-local restore statements emitted between plans in `runMany`. */
  readonly restore?: readonly PlanConditionalStatement[];
  /** Present when the plan performs database writes. */
  readonly writes?: true;
  /** Present when the plan can refuse only during post-commit decoding. */
  readonly deferredRefusal?: true;
  readonly answer: PlanAnswer;
  /** What `run` takes and answers. Never present: types alone carry it. */
  readonly "~types"?: {
    readonly input: TInput;
    readonly result: TResult;
    readonly bound: TBound;
  };
}

export interface CompiledPlan<
  TInput = Record<string, unknown>,
  TResult = unknown,
  TBound = Record<string, unknown>,
> extends PlanBody<TInput, TResult, TBound>,
    PlanFingerprint {
  /** What it touches; `run` reads neither this nor the fingerprint. */
  readonly tables: PlanTables;
}

/** The inputs of a call; of a program that takes none, an object of nothing. */
export type InputArg<TInput> = [keyof TInput] extends [never]
  ? Record<string, never>
  : TInput;

/**
 * A call: its inputs, then what its server gives, each left out where nothing
 * of it is required. Each form is a signature of its own, so a union of
 * programs is called with what every one of them takes.
 */
export type ProgramCall<TInput, TResult, TBound> = [keyof TBound] extends [
  never,
]
  ? Record<string, never> extends InputArg<TInput>
    ? (inputs?: InputArg<TInput>) => Promise<TResult>
    : (inputs: InputArg<TInput>) => Promise<TResult>
  : Record<string, never> extends TBound
    ? Record<string, never> extends InputArg<TInput>
      ? (inputs?: InputArg<TInput>, server?: TBound) => Promise<TResult>
      : (inputs: InputArg<TInput>, server?: TBound) => Promise<TResult>
    : (inputs: InputArg<TInput>, server: TBound) => Promise<TResult>;

/** What a call passes. */
export type ProgramArguments<TInput, TBound> = Parameters<
  ProgramCall<TInput, unknown, TBound>
>;

/** What `run` takes after `TPlan`; of a union, one tuple every member accepts. */
export type PlanArguments<TPlan> = 0 extends 1 & TPlan
  ? ProgramArguments<Record<string, unknown>, Record<string, unknown>>
  : MergeArguments<
      TPlan extends PlanBody<infer TInput, unknown, infer TBound>
        ? ProgramArguments<TInput, TBound>
        : never
    >;

type UnionToIntersection<T> = (
  T extends unknown
    ? (value: T) => void
    : never
) extends (value: infer TBoth) => void
  ? TBoth
  : never;

type KnownKeys<T> = T extends unknown
  ? string extends keyof T
    ? never
    : keyof T
  : never;

type ForbiddenKeys<T, TAll extends PropertyKey> = T extends unknown
  ? string extends keyof T
    ? never
    : Exclude<TAll, keyof T>
  : never;

/** Intersection of closed shapes: any key a union member forbids becomes `never`. */
type IntersectStrict<T> = [ForbiddenKeys<T, KnownKeys<T>>] extends [never]
  ? UnionToIntersection<T>
  : UnionToIntersection<T> & {
      readonly [K in ForbiddenKeys<T, KnownKeys<T>>]?: never;
    };

type MergeArguments<TArgs extends readonly unknown[]> = [
  TArgs extends unknown
    ? TArgs extends readonly [unknown?]
      ? true
      : never
    : never,
] extends [never]
  ? [
      TArgs extends unknown ? ([never] extends TArgs ? never : true) : never,
    ] extends [never]
    ? [
        TArgs extends unknown ? ([] extends TArgs ? never : true) : never,
      ] extends [never]
      ? [
          inputs?: NoInfer<IntersectStrict<NonNullable<TArgs[0]>>>,
          server?: NoInfer<IntersectStrict<NonNullable<TArgs[1]>>>,
        ]
      : [
          inputs: NoInfer<IntersectStrict<NonNullable<TArgs[0]>>>,
          server?: NoInfer<IntersectStrict<NonNullable<TArgs[1]>>>,
        ]
    : [
        inputs: NoInfer<IntersectStrict<NonNullable<TArgs[0]>>>,
        server: NoInfer<IntersectStrict<NonNullable<TArgs[1]>>>,
      ]
  : [
        TArgs extends unknown ? ([never] extends TArgs ? never : true) : never,
      ] extends [never]
    ? [
        TArgs extends unknown ? ([] extends TArgs ? never : true) : never,
      ] extends [never]
      ? [inputs?: NoInfer<IntersectStrict<NonNullable<TArgs[0]>>>]
      : [inputs: NoInfer<IntersectStrict<NonNullable<TArgs[0]>>>]
    : [never];

/** What `run` answers for `TPlan`; of `any`, `unknown`. */
export type PlanResult<TPlan> = 0 extends 1 & TPlan
  ? unknown
  : TPlan extends PlanBody<unknown, infer TResult, unknown>
    ? TResult
    : never;

/** The plans of a group, each with what its own call passes. */
export type PlanEntries<
  TPlans extends readonly PlanBody<unknown, unknown, unknown>[],
> = {
  readonly [K in keyof TPlans]: readonly [
    plan: TPlans[K],
    ...given: PlanArguments<TPlans[K]>,
  ];
};

/** One entry of a dynamic group: each union member keeps its own plan and arguments paired. */
export type AnyPlanEntry = readonly [
  plan: PlanBody<unknown, unknown, unknown>,
  ...given: unknown[],
];

type ExactArg<TGiven, TExpected> = string extends keyof NonNullable<TExpected>
  ? TExpected
  : TExpected & {
      readonly [K in Exclude<
        keyof NonNullable<TGiven>,
        keyof NonNullable<TExpected>
      >]?: never;
    };

type ExactGiven<TGiven extends readonly unknown[], TExpected> = {
  readonly [K in keyof TExpected]: K extends keyof TGiven
    ? ExactArg<TGiven[K], TExpected[K]>
    : TExpected[K];
};

export type ValidPlanEntry<TEntry> = TEntry extends readonly [
  infer TPlan extends PlanBody<unknown, unknown, unknown>,
  ...infer TGiven,
]
  ? ExactGiven<TGiven, PlanArguments<TPlan>> extends infer TArgs extends
      readonly unknown[]
    ? readonly [plan: TPlan, ...given: TArgs]
    : never
  : never;

/** What each plan of a group answers, in its place. */
export type PlanResults<TPlans extends readonly unknown[]> = {
  -readonly [K in keyof TPlans]: PlanResult<TPlans[K]>;
};

/** A preamble check run before plan statements in the same `runMany` transaction. */
export type BatchGuard =
  | {
      /** SQL boolean expression that must evaluate TRUE; fails atomically at statement 0 otherwise. */
      readonly check: string;
      readonly params?: readonly unknown[];
      readonly message?: string;
      /** Optional diagnostic label echoed into `ProgramError.meta.guardTag`. */
      readonly tag?: string;
      readonly sql?: never;
      readonly isFailure?: never;
    }
  | {
      /** Raw SQL statement prepended before plan statements; must raise a DB error on failure. */
      readonly sql: string;
      readonly params?: readonly unknown[];
      /** Classifies a raised DB error as a guard failure (never triggers automatic retry in store). */
      readonly isFailure?: (error: unknown) => boolean;
      readonly message?: string;
      readonly tag?: string;
      readonly check?: never;
    };

export interface RunManyOptions {
  readonly guard?: BatchGuard | readonly BatchGuard[];
}

/** What one entry of a dynamic group answers. */
export type EntryResult<TEntry> = TEntry extends readonly [
  infer TPlan,
  ...unknown[],
]
  ? PlanResult<TPlan>
  : never;
