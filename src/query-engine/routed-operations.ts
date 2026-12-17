import type {
  CacheableOperations,
  MutationOperations,
  Operations,
} from "@client/types";

/**
 * The client operation vocabulary, retained at the C-01 cutover.
 *
 * These four names are the only part of the deleted shipped routing module that
 * owners OUTSIDE the engine consume: the client (`isWriteOperation`), the
 * official cache (`isWriteOperation`), the extension surface
 * (`ROUTED_OPERATIONS`) and the `around` parts' read test (`isReadOperation`).
 * The text below is the deleted `write-engine/routing.ts` definitions verbatim,
 * so no operation changes classification at the cutover.
 */

export const READ_OPERATION_LIST: readonly CacheableOperations[] = [
  "findMany",
  "findUnique",
  "findFirst",
  "findUniqueOrThrow",
  "findFirstOrThrow",
  "count",
  "aggregate",
  "groupBy",
  "exist",
];

export const WRITE_OPERATION_LIST: readonly MutationOperations[] = [
  "create",
  "update",
  "delete",
  "upsert",
  "createMany",
  "updateMany",
  "deleteMany",
];

const READ_OPERATIONS: ReadonlySet<string> = new Set(READ_OPERATION_LIST);

/** Whether a public operation routes through the engine's read owner. */
export function isReadOperation(operation: string): boolean {
  return READ_OPERATIONS.has(operation);
}

/**
 * The operation names the engine owns a construction path for. Every client
 * operation family is here; a name outside it (there is none on the client path)
 * resolves to `undefined`.
 */
export const ROUTED_OPERATIONS: ReadonlySet<string> = new Set([
  ...READ_OPERATION_LIST,
  ...WRITE_OPERATION_LIST,
]);

/** Whether a public operation routes through the engine's write owner. */
export function isWriteOperation(operation: string): boolean {
  return ROUTED_OPERATIONS.has(operation) && !isReadOperation(operation);
}

/**
 * The verb an `…OrThrow` operation shares its whole envelope with: its schema,
 * its admission and its result. Every other verb is its own base.
 */
export function baseOperation(
  operation: Operations
): Exclude<Operations, "findUniqueOrThrow" | "findFirstOrThrow"> {
  if (operation === "findUniqueOrThrow") return "findUnique";
  if (operation === "findFirstOrThrow") return "findFirst";
  return operation;
}
