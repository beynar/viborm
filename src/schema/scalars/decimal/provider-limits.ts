/**
 * The ONE schema-plus-provider fixed-decimal admission decision.
 *
 * A decimal descriptor is a valid schema fact independently of provider
 * limits. The first boundary that combines a complete model map with a chosen
 * provider asks this pure owner whether every declared scalar or list fits.
 * It returns one structured refusal and performs no boundary-specific throw;
 * client and migration composition roots retain their own error classes.
 */

import type { Dialect } from "@drivers/types";
import type { AnyModel } from "@schema/model";
import { stateOf } from "@schema/record";
import type { Scalar } from "@schema/scalars/base";
import {
  type DecimalDescriptor,
  type DecimalDialect,
  describeProviderLimitRefusal,
} from "@validation/primitives/decimal-codec";

export interface DecimalProviderLimitRefusal {
  readonly modelName: string;
  readonly fieldName: string;
  readonly dialect: Dialect;
  readonly descriptor: DecimalDescriptor;
  readonly reason: string;
}

type NoDecimalLimit = "surrealql" | "snowflake";

const DECIMAL_DIALECT: Readonly<Partial<Record<Dialect, DecimalDialect>>> = {
  postgresql: "pg",
  mysql: "mysql",
  sqlite: "sqlite",
} satisfies Record<Exclude<Dialect, NoDecimalLimit>, DecimalDialect>;

/** Return the first declared decimal domain the selected provider cannot hold. */
export function findDecimalProviderLimitRefusal(
  schema: Record<string, AnyModel>,
  dialect: Dialect
): DecimalProviderLimitRefusal | undefined {
  const decimalDialect = DECIMAL_DIALECT[dialect];
  if (!decimalDialect) return;
  for (const modelName in schema) {
    if (!Object.hasOwn(schema, modelName)) continue;
    const scalars: Record<string, Scalar> = stateOf(schema[modelName]!).scalars;
    for (const fieldName in scalars) {
      if (!Object.hasOwn(scalars, fieldName)) continue;
      const state = stateOf(scalars[fieldName]!);
      if (state.type !== "decimal" || state.decimal === undefined) continue;
      const reason = describeProviderLimitRefusal(
        decimalDialect,
        state.decimal
      );
      if (reason === undefined) continue;
      return {
        modelName,
        fieldName,
        dialect,
        descriptor: state.decimal,
        reason,
      };
    }
  }
  return;
}

/** The shared diagnostic body; each composition root chooses its error model. */
export function describeDecimalProviderLimitRefusal(
  refusal: DecimalProviderLimitRefusal
): string {
  return `Decimal field '${refusal.modelName}.${refusal.fieldName}' cannot be stored by the '${refusal.dialect}' driver: ${refusal.reason}.`;
}
