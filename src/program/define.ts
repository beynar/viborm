import { TransactionBoundDriver } from "@drivers/driver";
import type { AnyDriver } from "@drivers/exports";
import {
  NotFoundError,
  QueryError,
  UnsupportedOperationError,
  ValidationError,
} from "@errors";
import { createFailureError } from "@query-engine/batch-error-attribution";
import { PendingOperation } from "@query-engine/pending-operation";
import type { QueryEngine } from "@query-engine/query-engine";
import type { Operation } from "@query-engine/raptor3/shared/schema";
import { readTransactionOperation } from "@query-engine/transaction-operation";
import { type Asked, compileProgram } from "./compile";
import { driverSend } from "./driver-send";
import { isProgramError, type ProgramError } from "./error";
import { Hole, type InputShape, type ProgramInput } from "./input";
import { run } from "./run";
import { refuse } from "./token";
import type { CompiledPlan, GuardFailureKind } from "./types";

/** An operation compiled once: called with its inputs, it answers what the operation answers. */
export interface Program<TInput, TResult> {
  (
    ...inputs: Record<string, never> extends TInput
      ? [inputs?: TInput]
      : [inputs: TInput]
  ): Promise<TResult>;
  /** The plan as JSON data, for `run` of `viborm/program/run`. */
  compile(): CompiledPlan<TInput, TResult>;
}

/**
 * Compiles the operation `build` describes over `inputs`. What a program
 * cannot hold is refused here, never at a call.
 */
export function define<TShape extends InputShape, TResult>(
  db: { readonly $driver: AnyDriver },
  inputs: TShape,
  build: (args: ProgramInput<TShape>) => PendingOperation<TResult>
): Program<ProgramInput<TShape>, TResult> {
  const holes = Object.fromEntries(
    Object.keys(inputs).map((name, index) => [name, new Hole(index, name)])
  );
  // A hole stands where a value of its input will: `build` only places it.
  const operation: object = build(holes as ProgramInput<TShape>);
  const { engine, asked } = askedOf(db, operation);
  const plan = compileProgram<ProgramInput<TShape>, TResult>(
    engine,
    inputs,
    asked
  );
  const send = driverSend(engine.driver, asked);
  const call: (
    ...given: Parameters<Program<ProgramInput<TShape>, TResult>>
  ) => Promise<TResult> = async (...given) => {
    try {
      return await run(send, plan, ...given);
    } catch (error) {
      throw isProgramError(error) ? asLibraryError(error, asked) : error;
    }
  };
  return Object.assign(call, { compile: () => plan });
}

/** The engine of `db`, and what `operation`, one of its own, asks of it. */
function askedOf(
  db: object,
  operation: object
): { engine: QueryEngine; asked: Asked } {
  const owner =
    operation instanceof PendingOperation &&
    readTransactionOperation(operation);
  if (!owner)
    return refuse(
      "A program describes one operation of a model: `define(db, inputs, (args) => db.user.findMany(...))`."
    );
  const engine: QueryEngine | undefined = Reflect.get(
    db,
    owner.scopeId(operation)
  );
  if (!engine)
    return refuse(
      "A program is described with the client it is defined on: `define(db, inputs, (args) => db...)`."
    );
  if (engine.driver instanceof TransactionBoundDriver)
    return refuse(
      "A program is defined on the root client, not inside $transaction."
    );
  if (engine.extensionChain)
    return refuse(
      "A program cannot run on an extended client: it would leave out what the extensions add."
    );
  return {
    engine,
    asked: {
      model: owner.model(operation),
      verb: owner.operation(operation) as Operation,
      // The verb its caller wrote, `OrThrow` included.
      operation: owner.unit(operation).operation!,
      args: operation.getArgs(),
    },
  };
}

/** What the library raises where the operation itself is asked. */
export function asLibraryError(
  error: ProgramError,
  { verb, ...asked }: Asked
): Error {
  // A guard names the model and the operation it stands for.
  const { code, message, path, meta } = error;
  const { model = asked.model, operation = asked.operation } = error;
  switch (code) {
    case "NOT_FOUND":
      return new NotFoundError(model, operation);
    case "FORBIDDEN":
    case "ASSERTION_FAILED": {
      const { kind, reason } = meta as {
        kind: GuardFailureKind;
        reason?: string;
      };
      return createFailureError(
        {
          // The library's own name for what is no other failure.
          kind: kind === "transaction" ? "query" : kind,
          message,
          reason,
          relation: path,
          raceable: false,
        },
        model,
        operation
      );
    }
    case "INVALID_INPUT":
      return new ValidationError(verb, [{ path: path ?? "", message }], {
        meta: { model },
      });
    case "INVALID_RESULT":
      return new QueryError(message, { meta: { model, operation, ...meta } });
    default:
      return new UnsupportedOperationError(message, {
        meta: { model, operation, ...meta },
      });
  }
}
