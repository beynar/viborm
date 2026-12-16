import type { DecimalDescriptor } from "@validation/primitives/decimal-codec";
import { MigrationError, VibORMErrorCode } from "../../errors";
import { readStoredDecimalDescriptor } from "../decimal";

export function requireCatalogDecimalDomain(
  dialect: "pg" | "mysql",
  table: string,
  column: string,
  precision: unknown,
  scale: unknown
): DecimalDescriptor {
  const descriptor = readStoredDecimalDescriptor(precision, scale, dialect);
  if (descriptor !== undefined) return descriptor;
  const message =
    dialect === "mysql"
      ? `MySQL "${table}"."${column}" DECIMAL(${String(precision)},${String(scale)}) is outside VibORM's fixed-decimal domain.`
      : `Column "${table}"."${column}" has NUMERIC(${String(precision)},${String(scale)}) outside VibORM's fixed-decimal domain.`;
  throw new MigrationError(message, VibORMErrorCode.MIGRATION_INVALID_STATE, {
    meta: {
      dialect: dialect === "pg" ? "postgresql" : "mysql",
      table,
      column,
      type: "invalid-catalog-decimal-domain",
    },
  });
}

export interface ScalarTypeContext {
  type: string;
  array?: boolean;
  withTimezone?: boolean;
  dimension?: number | undefined;
  /**
   * The declared fixed-decimal domain, for a `decimal` scalar. Every decimal
   * type on every dialect is DERIVED from it — there is no unconstrained
   * `numeric`, no `DECIMAL(65,30)`, and no TEXT decimal to fall back to.
   */
  decimal?: DecimalDescriptor | undefined;
}

export function requireDecimalDomain(
  context: ScalarTypeContext
): DecimalDescriptor {
  if (context.decimal) return context.decimal;
  throw new MigrationError(
    "A decimal column has no declared precision and scale. " +
      "The fixed-decimal domain is declared once, on the scalar, and every physical type is derived from it.",
    VibORMErrorCode.INVALID_INPUT,
    { meta: { scalarType: "decimal" } }
  );
}

export function defaultType(
  defaults: Readonly<Record<string, string>> & { readonly string: string },
  type: string
): string {
  return type !== "datetimetz" &&
    type !== "timetz" &&
    Object.hasOwn(defaults, type)
    ? defaults[type]!
    : defaults.string;
}
