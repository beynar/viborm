/**
 * Where a DECLARED identifier domain is read from, and how it becomes a column.
 *
 * There is no second declaration: `ScalarState.autoGenerate` — the same record
 * `.uuid()`, `.ulid()`, `.ksuid()`, `.nanoid()` and `.cuid()` already write —
 * IS the domain. This module only projects it into the shape the codec takes,
 * and answers the one storage question the projection cannot: which physical
 * representation and which column spelling this domain has on a given dialect,
 * with a native type override taken into account.
 *
 * Storage lives HERE rather than in the codec because it is the only part of
 * the identifier language that speaks a dialect's vocabulary. The codec below
 * it stays pure — it takes a representation, never a provider — so the
 * validation schemas, which run long before any adapter exists, can use it.
 */

import {
  type IdDomain,
  type IdFormat,
  type IdRepresentation,
  idByteLength,
  isIdFormat,
} from "@validation/primitives/id-codec";
import type { AutoGenerate, ScalarState } from "../common";
import {
  type NativeDialect,
  type NativeTypeDeclaration,
  nativeTypeFor,
} from "../native-types-core";

// =============================================================================
// THE DECLARED DOMAIN
// =============================================================================

const DOMAINS = new WeakMap<ScalarState, IdDomain>();

/**
 * The identifier domain a scalar state declares, or `undefined`.
 *
 * Only a NAMED format declares one. `.id()` installs a ULID generator without
 * naming a format (see {@link AutoGenerate.implicit}), so a `.id()` key has no
 * domain: nothing admits its values and nothing narrows its storage.
 *
 * A LIST answers `undefined` deliberately, exactly as the decimal descriptor
 * lookup does: physical parameter encoding, projection, decode and DDL must
 * not bind a whole container as one compact identifier. List admission reads
 * the same declaration through idMemberDomainOfState instead.
 *
 * The projection is memoized per state so the hot write path compares and
 * encodes against one object instead of allocating a domain per value.
 */
export function idDomainOfState(
  state: ScalarState | undefined
): IdDomain | undefined {
  return state?.array === true ? undefined : idMemberDomainOfState(state);
}

/** The named member domain, also used by lists with plain string storage. */
export function idMemberDomainOfState(
  state: ScalarState | undefined
): IdDomain | undefined {
  if (state === undefined || state.type !== "string") return undefined;
  const existing = DOMAINS.get(state);
  if (existing) return existing;
  const generate = state.autoGenerate;
  if (generate === undefined || !isIdFormat(generate.kind)) return undefined;
  // A format the caller did not NAME is not a domain the caller asserted:
  // `.id()` declares a key and carries a generator for convenience, and its
  // values stay whatever a string column holds. `.ulid().id()` names the
  // format and gets the domain, the admission and the compact column.
  if (generate.implicit === true) return undefined;
  const domain: IdDomain = {
    format: generate.kind,
    prefix: generate.prefix,
    length: generate.length,
  };
  DOMAINS.set(state, domain);
  return domain;
}

// =============================================================================
// PHYSICAL STORAGE
// =============================================================================

/** The three dialects a column spelling is asked for. */
export type IdDialect = Exclude<NativeDialect, "bigquery">;
export const ID_DIALECTS: readonly IdDialect[] = ["pg", "mysql", "sqlite"];

/** What one domain is physically, on one dialect. */
export interface IdStorage {
  readonly representation: IdRepresentation;
  /** The column type this dialect spells it with. */
  readonly columnType: string;
}

const TEXT_FAMILY: Record<IdDialect, RegExp> = {
  pg: /^(?:text|citext|varchar\(\d+\))$/,
  mysql: /^(?:TINYTEXT|TEXT|MEDIUMTEXT|LONGTEXT|VARCHAR\(\d+\)|CHAR\(\d+\))$/,
  sqlite: /^TEXT$/,
};
const MYSQL_SIZED_BINARY = /^(?:BINARY|VARBINARY)\((\d+)\)$/;

const isUuid = (format: IdFormat) => format === "uuid" || format === "uuidv7";

const TEXT_DESC: Record<IdDialect, string> = {
  pg: "text, citext, varchar(n)",
  mysql: "TEXT, TINYTEXT, MEDIUMTEXT, LONGTEXT, VARCHAR(n), CHAR(n)",
  sqlite: "TEXT",
};

function defaultIdStorage(format: IdFormat, dialect: IdDialect): IdStorage {
  const width = idByteLength(format);
  if (width === undefined) {
    return {
      representation: "text",
      columnType: dialect === "pg" ? "text" : "TEXT",
    };
  }
  if (dialect === "pg") {
    return isUuid(format)
      ? { representation: "uuid", columnType: "uuid" }
      : { representation: "bytes", columnType: "bytea" };
  }
  return {
    representation: "bytes",
    columnType: dialect === "mysql" ? `BINARY(${width})` : "BLOB",
  };
}

function binaryRepresentation(
  type: string,
  format: IdFormat,
  dialect: IdDialect
): IdRepresentation | undefined {
  const width = idByteLength(format);
  if (width === undefined) return;
  if (dialect === "pg") {
    return type === "bytea"
      ? "bytes"
      : type === "uuid" && isUuid(format)
        ? "uuid"
        : undefined;
  }
  if (type === "BLOB") return "bytes";
  if (dialect === "mysql") {
    const sized = MYSQL_SIZED_BINARY.exec(type);
    if (sized && Number(sized[1]) === width) return "bytes";
  }
  return;
}

export function idStorageOf(
  domain: IdDomain,
  declaration: NativeTypeDeclaration | undefined,
  dialect: IdDialect
): IdStorage | undefined {
  const nativeType = nativeTypeFor(declaration, dialect);
  if (nativeType === undefined) return defaultIdStorage(domain.format, dialect);
  const type = nativeType.type;
  if (TEXT_FAMILY[dialect].test(type)) {
    return { representation: "text", columnType: type };
  }
  const representation = binaryRepresentation(type, domain.format, dialect);
  return representation === undefined
    ? undefined
    : { representation, columnType: type };
}

export function describeIdNativeTypes(
  format: IdFormat,
  dialect: IdDialect
): string {
  const width = idByteLength(format);
  const text = TEXT_DESC[dialect];
  if (width === undefined) return text;
  const binary =
    dialect === "pg"
      ? isUuid(format)
        ? "uuid, bytea"
        : "bytea"
      : dialect === "mysql"
        ? `BINARY(${width}), VARBINARY(${width}), BLOB`
        : "BLOB";
  return `${binary}, ${text}`;
}
