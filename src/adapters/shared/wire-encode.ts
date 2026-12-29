/**
 * What each SQL dialect is sent for one validated logical value: the parameter
 * itself, never the SQL around it.
 *
 * A value here has crossed its field's validation schema (a temporal is its
 * ISO text, a decimal a Decimal or its text), so nothing is judged again but
 * what only the wire refuses. The adapters take the rules a dialect spells in
 * several places; an executor that carries no adapter takes
 * {@link encodeWireScalar} and {@link encodeWireList}. Codecs only: no error
 * class, schema, driver or `Sql`.
 */
import {
  type DateTimePhysicalForm,
  encodeMySqlDateTime,
  encodePhysicalDateTime,
  encodePostgresTemporal,
} from "@validation/primitives/datetime-physical-codec";
import {
  canonicalizeDecimal,
  type DecimalDescriptor,
  encodePhysicalDecimal,
} from "@validation/primitives/decimal-codec";
import { fitsDomain } from "@validation/primitives/decimal-value";
import {
  encodePhysicalId,
  type IdentifierColumn,
} from "@validation/primitives/id-codec";
import { arrayLiteralText } from "./array-literal";

export type WireDialect = "postgresql" | "sqlite" | "mysql";

/** What a parameter is, as plain data. */
export interface WireScalarSpec {
  /** The scalar's type, as a decoded `Leaf` names it. */
  readonly type: string;
  readonly decimal?: DecimalDescriptor;
  /** The column's declared physical timestamp; SQLite alone has a choice. */
  readonly dateTime?: DateTimePhysicalForm;
  readonly id?: IdentifierColumn;
  /** A PostgreSQL `timetz` column. */
  readonly timeWithZone?: boolean;
  /** The driver binds no bigint (D1): its digits travel, under a SQL cast. */
  readonly castBigInt?: boolean;
  /** A coordinate of a `point` value: longitude or latitude. */
  readonly coord?: "lon" | "lat";
  /** Fixed dimension of a `vector` column or input. */
  readonly dimension?: number;
  /** Native PostgreSQL storage for a `vector` column. */
  readonly vectorStorage?: "vector" | "halfvec";
  /** Wraps a non-array JSON operand in a 1-element array for `array_contains`. */
  readonly jsonArrayWrap?: true;
  /** The value is a member of a stored list, not a column's own value. */
  readonly member?: boolean;
  /** The value is a whole list of this scalar. */
  readonly list?: boolean;
}

/**
 * JSON-serialize a value for dialects that store lists/JSON as JSON text
 * (MySQL, SQLite). BigInt has no JSON representation, so it serializes as a
 * string; the result parser converts it back via the scalar's bigint type.
 */
export const stringifyJson = (value: unknown): string =>
  JSON.stringify(value, (_key, v) =>
    typeof v === "bigint" ? v.toString() : v
  );

export const postgresTime = (iso: string, withZone?: boolean): string =>
  withZone ? `${iso}+00` : iso;

/** A date and a list member keep their ISO text; a timestamp is `DATETIME`'s. */
export const mysqlDateTime = (iso: string, member?: boolean): string =>
  member || iso.length === 10 ? iso : encodeMySqlDateTime(iso);

/** A list member keeps its ISO text whatever a scalar column physically holds. */
export const sqliteDateTime = (
  iso: string,
  form: DateTimePhysicalForm,
  member?: boolean
): string | number => (member ? iso : encodePhysicalDateTime(iso, form));

/** Whether a SQLite INTEGER holds `value`; a wider one is stored as a REAL. */
export const isInt64 = (value: bigint): boolean =>
  BigInt.asIntN(64, value) === value;
export const INT64_REFUSAL =
  "SQLite bigint values must fit signed 64-bit integers.";

/** The parameter `value` binds as, or `null` where there is none. */
export function encodeWireScalar(
  value: unknown,
  spec: WireScalarSpec,
  dialect: WireDialect
): unknown {
  if (value === null || value === undefined) return null;
  if (spec.list) return encodeWireList(value as unknown[], spec, dialect);
  const { type, id, member } = spec;
  const postgres = dialect === "postgresql";
  const sqlite = dialect === "sqlite";
  if (id)
    return encodePhysicalId(value as string, id.domain, id.representation);
  switch (type) {
    case "boolean":
      return sqlite && !member ? (value ? 1 : 0) : value;
    case "bigint":
      return member || spec.castBigInt ? String(value) : value;
    case "decimal":
      return encodePhysicalDecimal(
        canonicalizeDecimal(value)!,
        spec.decimal!,
        // JSON holds no exact decimal, and SQLite has no decimal column.
        sqlite || (member && !postgres) ? "coefficient" : "text"
      );
    case "datetime":
    case "date": {
      const iso = value as string;
      if (postgres) return encodePostgresTemporal(iso);
      if (!sqlite) return mysqlDateTime(iso, member);
      const form = (type === "datetime" && spec.dateTime) || "text";
      return sqliteDateTime(iso, form, member);
    }
    case "time":
      return postgresTime(value as string, postgres && spec.timeWithZone);
    case "json": {
      const jsonValue =
        spec.jsonArrayWrap && !Array.isArray(value) ? [value] : value;
      return member ? jsonValue : JSON.stringify(jsonValue);
    }
    case "point": {
      const point = value as {
        readonly longitude: number;
        readonly latitude: number;
      };
      return spec.coord === "lon" ? point.longitude : point.latitude;
    }
    case "vector":
      return `[${(value as readonly number[]).join(",")}]`;
    default:
      return value;
  }
}

/** The one parameter a whole list binds as. */
export function encodeWireList(
  values: readonly unknown[],
  spec: WireScalarSpec,
  dialect: WireDialect
): unknown {
  const members = encodeWireMembers(values, { ...spec, member: true }, dialect);
  // A member that is a bigint is its digits by now.
  if (dialect !== "postgresql") return JSON.stringify(members);
  // Types no driver knows how to write an array of travel as PostgreSQL's own
  // text; the driver writes every other array.
  return spec.id || ["enum", "decimal", "blob"].includes(spec.type)
    ? arrayLiteralText(members)
    : members;
}

/** The members of a list, each encoded as a column's own value and not a stored list's. */
export function encodeWireMembers(
  values: readonly unknown[],
  spec: WireScalarSpec,
  dialect: WireDialect
): unknown[] {
  const item: WireScalarSpec = { ...spec, list: false };
  return values.map((value) => encodeWireScalar(value, item, dialect));
}

/**
 * The canonical text of an exact decimal, or `undefined`: one in `descriptor`'s
 * domain, or any where no column bounds it.
 */
export function admitWireDecimal(
  value: unknown,
  descriptor?: DecimalDescriptor
): string | undefined {
  const canonical = canonicalizeDecimal(value);
  return canonical !== undefined &&
    descriptor &&
    !fitsDomain(canonical, descriptor.precision, descriptor.scale)
    ? undefined
    : canonical;
}
