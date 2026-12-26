/**
 * The compiled plan: everything a program needs at run time, as JSON.
 *
 * A plan crosses `JSON.stringify` and `JSON.parse` unchanged, so it can be
 * built in one place and run in another. Its keys are therefore a wire format:
 * {@link CompiledPlan.v} is the only version an executor reads.
 */
import type { WireDialect, WireScalarSpec } from "@adapters/shared/wire-encode";
import type {
  DecodeProfile,
  Shape,
} from "@query-engine/raptor3/shared/decoder";
import type { DecimalDescriptor } from "@validation/primitives/decimal-codec";
import type { IdentifierColumn } from "@validation/primitives/id-codec";

/** The transport a plan was compiled for: D1 speaks SQLite and binds less. */
export type ProgramTarget = "pg" | "sqlite" | "d1" | "mysql";

export interface SendQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface SendResult {
  readonly rows: readonly Record<string, unknown>[];
  readonly rowCount?: number;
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
  | { readonly $t: "json"; readonly v: string };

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
  | "enum"
  | "order";

/** One declared input: what the caller may pass, and the facts of the column it meets. */
export interface InputSlot {
  readonly name: string;
  readonly kind: InputKind;
  readonly list?: true;
  readonly optional?: true;
  readonly nullable?: true;
  readonly nonNegative?: true;
  /** What a column is divided by. */
  readonly nonZero?: true;
  /** Always present on a `decimal`. */
  readonly decimal?: DecimalDescriptor;
  /** The identifier domain of a `string`. */
  readonly id?: IdentifierColumn;
  /** Always present on an `enum`. */
  readonly enumValues?: readonly string[];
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
 * One parameter: a constant, the input `i` as the database is sent it, or what
 * the call generates, once however many statements bind it.
 */
export type PlanBind =
  | { readonly k: "const"; readonly v: PlanConst }
  | {
      readonly k: "in";
      readonly i: number;
      /** How the value travels, where it is not the slot's own way. */
      readonly spec?: WireScalarSpec;
      /** The magnitude of a number: a negative `take` reads backwards. */
      readonly abs?: true;
      /** A list as PostgreSQL's array text, for `= ANY($1::type[])`. */
      readonly pgArray?: true;
    }
  | {
      readonly k: "gen";
      readonly g: GenKind;
      readonly prefix?: string;
      /** Of a `nanoid`. */
      readonly length?: number;
      /** The column it meets, where its own kind does not say how it travels. */
      readonly spec?: WireScalarSpec;
    };

/**
 * One decision an input takes about the SQL; its answer names the branch a
 * {@link Fragment} takes: `"absent"` where its input `i` is not given.
 * `any`'s `of` are inputs too, `tuple`'s `of` earlier choices.
 */
export type PlanChoice =
  | {
      /** `"present"`. */
      readonly k: "presence";
      readonly i: number;
    }
  | {
      /** `"null"` or `"value"`. */
      readonly k: "null";
      readonly i: number;
    }
  | {
      /** `"empty"` or `"nonEmpty"`. */
      readonly k: "empty";
      readonly i: number;
    }
  | {
      /** `"neg"` or `"pos"`. */
      readonly k: "sign";
      readonly i: number;
    }
  | {
      /** `"asc"` or `"desc"`. */
      readonly k: "order";
      readonly i: number;
    }
  | {
      /** `"none"`, or `"some"` when an input of `of` is given. */
      readonly k: "any";
      readonly of: readonly number[];
    }
  | {
      /** The answers of `of`, joined by commas. */
      readonly k: "tuple";
      readonly of: readonly number[];
    };

/** A piece of a statement. `p`, `i` and `e` are all positions in `plan.binds`. */
export type Fragment =
  | string
  /** One parameter. */
  | { readonly p: number }
  /** A non-negative integer written in the SQL: MySQL's `LIMIT` takes no parameter. */
  | { readonly i: number }
  /** A non-empty list, one parameter a member, each between the texts of `w`. */
  | { readonly e: number; readonly w?: readonly [string, string] }
  /** The branch `choices[c]` answers; `b` states every answer. */
  | {
      readonly c: number;
      readonly b: Readonly<Record<string, readonly Fragment[]>>;
    };

export interface PlanStatement {
  readonly parts: readonly Fragment[];
}

export type GuardFailureKind =
  | "notFound"
  | "forbidden"
  | "foreignKey"
  | "nestedWrite"
  | "transaction";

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
  /** Why a `forbidden` is, where the operation alone does not say it. */
  readonly reason?: string;
}

/** What answers the call: rows and how they are read, how many, or nothing. */
export type PlanAnswer =
  | PlanRows
  | {
      readonly as: "count";
      readonly step: number;
      /** The rows the statement returned, or the count its client answers. */
      readonly count: "rows" | "rowCount";
    }
  | { readonly as: "void" };

interface PlanRows {
  /** The statement whose rows they are. */
  readonly step: number;
  /** Every row, the first, or one field of the first. */
  readonly as: "many" | "first" | "field";
  readonly shape: Shape;
  /** The field `as: "field"` answers. */
  readonly field?: string;
  /** No row is a `NOT_FOUND` of this operation. */
  readonly required?: { readonly model: string; readonly operation: string };
  /** The rows came backwards: always, or where this choice answered `"neg"`. */
  readonly reversed?: boolean | number;
  /** The answer where there is no row and none is required. */
  readonly empty?: null | 0 | false | Record<string, never>;
}

export interface CompiledPlan<
  TInput = Record<string, unknown>,
  TResult = unknown,
> {
  readonly v: 1;
  readonly dialect: WireDialect;
  readonly target: ProgramTarget;
  /**
   * SQLite's `?NNN` placeholders, equal values sharing one: its client binds
   * them by position. Always so on `d1`.
   */
  readonly numbered?: true;
  readonly profile: DecodeProfile;
  readonly inputs: readonly InputSlot[];
  readonly binds: readonly PlanBind[];
  readonly choices: readonly PlanChoice[];
  readonly statements: readonly PlanStatement[];
  readonly guards?: readonly PlanGuard[];
  readonly answer: PlanAnswer;
  /** What `run` takes and answers. Never present: types alone carry it. */
  readonly "~types"?: { readonly input: TInput; readonly result: TResult };
}
