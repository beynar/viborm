// Args schema factories - re-exports

import { ValidationError } from "@errors";
import { type AnyModel, getModelKeyCatalog } from "@schema/model";
import { viewFacts } from "@schema/view/facts";
import { lazyRecord } from "../../lazy";
import type { SchemaRegistryOperation } from "../../types";
import type { CoreSchemas } from "../core";
import type { ScalarSchemas } from "../index";
import {
  type AggregateArgs,
  type CountArgs,
  type ExistArgs,
  type GroupByArgs,
  getAggregateArgs,
  getCountArgs,
  getExistArgs,
  getGroupByArgs,
} from "./aggregate";
import {
  type FindFirstArgs,
  type FindManyArgs,
  type FindUniqueArgs,
  getFindFirstArgs,
  getFindManyArgs,
  getFindUniqueArgs,
} from "./find";
import type {
  CreateArgs,
  CreateManyArgs,
  DeleteArgs,
  DeleteManyArgs,
  UpdateArgs,
  UpdateManyArgs,
  UpsertArgs,
} from "./mutation";
import {
  getCreateArgs,
  getCreateManyArgs,
  getDeleteArgs,
  getDeleteManyArgs,
  getUpdateArgs,
  getUpdateManyArgs,
  getUpsertArgs,
} from "./mutation";

// Aggregate exports
export {
  getAggregateArgs,
  getAggregateScalarSchemas,
  getCountArgs,
  getExistArgs,
  getGroupByArgs,
} from "./aggregate";
// Find exports
export { getFindFirstArgs, getFindManyArgs, getFindUniqueArgs } from "./find";
// Mutation exports
export {
  getCreateArgs,
  getCreateManyArgs,
  getDeleteArgs,
  getDeleteManyArgs,
  getUpdateArgs,
  getUpdateManyArgs,
  getUpsertArgs,
} from "./mutation";

export type ArgsSchemas<M extends AnyModel, F extends ScalarSchemas<M>> = {
  findUnique: FindUniqueArgs<M, F>;
  findFirst: FindFirstArgs<M, F>;
  findMany: FindManyArgs<M, F>;
  create: CreateArgs<M, F>;
  createMany: CreateManyArgs<M, F>;
  update: UpdateArgs<M, F>;
  updateMany: UpdateManyArgs<M, F>;
  delete: DeleteArgs<M, F>;
  deleteMany: DeleteManyArgs<M, F>;
  upsert: UpsertArgs<M, F>;
  count: CountArgs<M, F>;
  exist: ExistArgs<M, F>;
  aggregate: AggregateArgs<M, F>;
  groupBy: GroupByArgs<M, F>;
};

export type ReadOperation =
  | "findMany"
  | "findUnique"
  | "findFirst"
  | "count"
  | "exist"
  | "aggregate"
  | "groupBy";

const READ_OPERATIONS: ReadonlySet<string> = new Set<ReadOperation>([
  "findMany",
  "findUnique",
  "findFirst",
  "count",
  "exist",
  "aggregate",
  "groupBy",
]);

/** One classification of an admitted operation; a read allocates no write work. */
export function isReadOperation(
  operation: SchemaRegistryOperation
): operation is ReadOperation {
  return READ_OPERATIONS.has(operation);
}

const unavailableOperations = new WeakSet<ValidationError>();

/** The engine reports an unavailable schema as an unsupported operation. */
export function isUnavailableOperation(
  error: unknown
): error is ValidationError {
  return error instanceof ValidationError && unavailableOperations.has(error);
}

function admitReadOnly(
  model: AnyModel,
  operation: SchemaRegistryOperation
): void {
  if (
    isReadOperation(operation) &&
    (operation !== "findUnique" ||
      getModelKeyCatalog(model).addressableKeys.length)
  )
    return;
  const name = model["~"].names.ts;
  const subject = `${model["~"].state.readOnly ? "Model" : "View"} '${name}'`;
  const message =
    operation === "findUnique"
      ? `${subject} has no key for ${operation}.`
      : `${subject} is read-only (${operation}).`;
  const error = new ValidationError(
    operation,
    [{ path: "operation", message }],
    { meta: { model: name } }
  );
  unavailableOperations.add(error);
  throw error;
}

export const getArgsSchemas = <M extends AnyModel, F extends ScalarSchemas<M>>(
  model: M,
  _fieldSchemas: F,
  core: CoreSchemas<M, F>
): ArgsSchemas<M, F> => {
  // Each operation's arg schema is built on first access and memoized. The
  // validator only reads a single `args[operation]` per query, so unused
  // operations are never constructed — and because each builder pulls from the
  // lazy `core` object, only the core schemas that operation needs get built.
  return lazyRecord<ArgsSchemas<M, F>>(
    {
      findUnique: () => getFindUniqueArgs(model, core),
      findFirst: () => getFindFirstArgs(model, core),
      findMany: () => getFindManyArgs(model, core),
      create: () => getCreateArgs(model, core),
      createMany: () => getCreateManyArgs(model, core),
      update: () => getUpdateArgs(model, core),
      updateMany: () => getUpdateManyArgs(model, core),
      delete: () => getDeleteArgs(model, core),
      deleteMany: () => getDeleteManyArgs(model, core),
      upsert: () => getUpsertArgs(model, core),
      count: () => getCountArgs(model, core),
      exist: () => getExistArgs(core),
      aggregate: () => getAggregateArgs(model, core),
      groupBy: () => getGroupByArgs(model, _fieldSchemas, core),
    },
    model["~"].state.readOnly || viewFacts(model)
      ? (operation) => admitReadOnly(model, operation)
      : undefined
  );
};
