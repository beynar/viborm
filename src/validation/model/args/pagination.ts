import { createSchema, fail } from "../../primitives/helpers";
import { integer, validateInteger } from "../../primitives/number";
import { valueNodeOr } from "../../primitives/parameter";
import type { V } from "../../primitives/v";

export type PaginationTakeSchema = V.Integer;
export type PaginationSkipSchema = V.Schema<number, number>;

export const paginationTake = (): PaginationTakeSchema =>
  valueNodeOr(integer());

function nonNegativeInteger(message: string): V.Schema<number, number> {
  return createSchema<number, number>("integer", (value) => {
    const result = validateInteger(value);
    if (result.issues) return result;
    return result.value < 0 ? fail(message) : result;
  });
}

export const paginationSkip = (): PaginationSkipSchema =>
  valueNodeOr(nonNegativeInteger("skip must be >= 0"));

export type BulkWriteLimitSchema = V.Schema<number, number>;

export const bulkWriteLimit = (): BulkWriteLimitSchema =>
  nonNegativeInteger("limit must be >= 0");
