import { FeatureNotSupportedError } from "@errors";
import { SqlOperationContext } from "@query-engine/raptor3/shared/sql-operation-context";
import { isReadOperation } from "@query-engine/routed-operations";
import type { TransactionOptionSupport } from "./index";

export function readOnlyRefusal(
  dialect: string,
  operation: string,
  reason: string
): FeatureNotSupportedError {
  return new FeatureNotSupportedError(dialect, operation, reason);
}

/** Refuse a write even when a caller only prepares or inspects its SQL. */
export function readOnlyOperationContext(
  refuse: (operation: string) => Error
): typeof SqlOperationContext {
  return class ReadOnlyOperationContext extends SqlOperationContext {
    constructor(...args: ConstructorParameters<typeof SqlOperationContext>) {
      const operation = args[3];
      if (!isReadOperation(operation)) throw refuse(operation);
      super(...args);
    }
  };
}

/** Uniform transaction-option refusal for stateless read-only HTTP drivers. */
export function readOnlyTransactionOptionSupport(
  reason: string
): TransactionOptionSupport {
  return {
    isolationLevel: "unsupported",
    isolationLevelReason: reason,
    timeout: false,
    timeoutReason: reason,
    maxWait: "unsupported",
    maxWaitReason: reason,
  };
}

/** `$executeRaw` and `$executeRawUnsafe`, which state a write by their name. */
export function isRawWrite(operation: string | undefined): boolean {
  return operation === "$executeRaw" || operation === "$executeRawUnsafe";
}
