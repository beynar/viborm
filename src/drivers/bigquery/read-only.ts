import {
  readOnlyOperationContext,
  readOnlyRefusal as refuse,
} from "../shared/read-only";

export { isRawWrite } from "../shared/read-only";

const REASON =
  "VibORM only reads BigQuery. BigQuery does not enforce primary or foreign keys. Use BigQuery directly for writes.";
export const readOnlyRefusal = (operation: string) =>
  refuse("bigquery", operation, REASON);
export const BigQueryOperationContext =
  readOnlyOperationContext(readOnlyRefusal);
