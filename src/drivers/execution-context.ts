import type { ResolvedExtensionChain } from "@extensions/chain";
import type { QueryExecutionContext } from "./types";

interface TrustedExecutionContext {
  readonly cs?: string;
  readonly id?: string;
  readonly ig?: () => string;
  readonly ec?: ResolvedExtensionChain;
  readonly m?: string;
  readonly n?: boolean;
  readonly o?: string;
  readonly tp?: TransactionPhaseNotifications;
  readonly rc?: true;
}

/** Private exact transaction lifecycle facts attached only to trusted contexts. */
export interface TransactionPhaseNotifications {
  readonly readyToCommit: () => void;
  readonly committed: () => void;
}

class TrustedSnapshot {
  readonly #values: TrustedExecutionContext;
  readonly model?: string;
  readonly operation: string | undefined;
  declare readonly correlationId?: string;
  declare readonly named?: boolean;
  static readonly #lazyCorrelationId: PropertyDescriptor = {
    configurable: false,
    enumerable: true,
    get(this: object) {
      return TrustedSnapshot.values(this)?.ig?.();
    },
  };
  constructor(values: TrustedExecutionContext) {
    this.#values = values;
    if (values.m) this.model = values.m;
    this.operation = values.o;
    if (values.ig)
      Object.defineProperty(
        this,
        "correlationId",
        TrustedSnapshot.#lazyCorrelationId
      );
    else this.correlationId = values.id || undefined;
    if (values.n !== undefined) this.named = values.n;
    Object.freeze(this);
  }
  static values(context: object): TrustedExecutionContext | undefined {
    return #values in context
      ? (context as TrustedSnapshot).#values
      : undefined;
  }
}
const trusted = (context: object) => TrustedSnapshot.values(context);
const valuesOf = (context: QueryExecutionContext): TrustedExecutionContext =>
  trusted(context) ?? snapshotExternalExecutionContext(context);
const deriveContext = (
  context: QueryExecutionContext,
  patch: Partial<TrustedExecutionContext>
): QueryExecutionContext =>
  createTrustedExecutionContext({ ...valuesOf(context), ...patch });

export function createExecutionContext(
  values: QueryExecutionContext,
  correlationIdFactory?: () => string,
  extensionChain?: ResolvedExtensionChain,
  callsite?: string
): QueryExecutionContext {
  if (!correlationIdFactory) {
    return snapshotExecutionContext(
      values,
      undefined,
      undefined,
      extensionChain
    );
  }

  let correlationId: string | undefined;
  return createTrustedExecutionContext({
    cs: callsite,
    ig: () => (correlationId ??= correlationIdFactory()),
    ec: extensionChain,
    m: readString(values, "model"),
    n: readBoolean(values),
    o: readString(values, "operation"),
  });
}

export function snapshotExecutionContext(
  context: QueryExecutionContext | undefined,
  boundContext?: QueryExecutionContext,
  fallbackOperation?: string,
  extensionChainOverride?: ResolvedExtensionChain
): QueryExecutionContext {
  const tc = context ? trusted(context) : undefined;
  const cv = tc ?? snapshotExternalExecutionContext(context);
  const tb = boundContext ? trusted(boundContext) : undefined;
  const bv =
    context === boundContext
      ? cv
      : (tb ?? snapshotExternalExecutionContext(boundContext));
  const ig = cv.ig ?? (cv.id === undefined ? bv.ig : undefined);
  const next: TrustedExecutionContext = {
    cs: cv.cs ?? bv.cs,
    id: ig ? undefined : (cv.id ?? bv.id),
    ig,
    ec: cv.ec ?? bv.ec ?? extensionChainOverride,
    m: cv.m ?? bv.m,
    n: cv.n ?? bv.n,
    o: cv.o ?? bv.o ?? fallbackOperation,
    tp: cv.tp ?? bv.tp,
    ...((cv.rc ?? bv.rc) && { rc: true as const }),
  };

  if (context && tc && sameContext(tc, next)) return context;
  if (boundContext && tb && sameContext(tb, next)) return boundContext;
  return createTrustedExecutionContext(next);
}

export function deriveRecoverableExecutionContext(
  context: QueryExecutionContext
): QueryExecutionContext {
  return deriveContext(context, { rc: true });
}

/** Whether this trusted context's failure is recovered by its owner. */
export function isRecoverableExecution(
  context: QueryExecutionContext | undefined
): boolean {
  return context !== undefined && trusted(context)?.rc === true;
}

export function deriveStatementExecutionContext(
  context: QueryExecutionContext,
  model: string
): QueryExecutionContext {
  return deriveContext(context, { m: model });
}

/**
 * A client view answers this symbol with its official instrumentation's
 * `diagnostics`: what `createMigrationClient` discloses through `$driver`.
 */
export const CLIENT_DIAGNOSTICS = Symbol("viborm.client.diagnostics");

/** Read only the chain attached by the trusted context owner. */
export function getExecutionExtensionChain(
  context: QueryExecutionContext | undefined
): ResolvedExtensionChain | undefined {
  return context ? trusted(context)?.ec : undefined;
}

/** `value` as a trusted execution context, if it is one. */
export function trustedExecutionContext(
  value: object
): QueryExecutionContext | undefined {
  return trusted(value) === undefined ? undefined : value;
}

/** The origin belongs to the exact deferred operation, never caller-spoofed metadata. */
export function getExecutionCallsite(
  context: QueryExecutionContext | undefined
): string | undefined {
  return context ? trusted(context)?.cs : undefined;
}

/** Attach private lifecycle notifications without accepting caller-spoofed state. */
export function bindExecutionTransactionPhases(
  context: QueryExecutionContext,
  transactionPhases: TransactionPhaseNotifications
): QueryExecutionContext {
  return deriveContext(context, { tp: transactionPhases });
}

/** Add one private lifecycle reader without replacing an existing consumer. */
export function appendExecutionTransactionPhases(
  context: QueryExecutionContext,
  appendedPhases: TransactionPhaseNotifications
): QueryExecutionContext {
  const values = valuesOf(context);
  const existing = values.tp;
  return createTrustedExecutionContext({
    ...values,
    tp:
      existing === undefined
        ? appendedPhases
        : {
            readyToCommit: () => {
              appendedPhases.readyToCommit();
              existing.readyToCommit();
            },
            committed: () => {
              appendedPhases.committed();
              existing.committed();
            },
          },
  });
}

/** Read lifecycle notifications only from a context created by this owner. */
export function getExecutionTransactionPhases(
  context: QueryExecutionContext | undefined
): TransactionPhaseNotifications | undefined {
  return context ? trusted(context)?.tp : undefined;
}

function createTrustedExecutionContext(
  values: TrustedExecutionContext
): QueryExecutionContext {
  return new TrustedSnapshot(values) as QueryExecutionContext;
}

function snapshotExternalExecutionContext(
  value: QueryExecutionContext | undefined
): TrustedExecutionContext {
  return {
    id: readString(value, "correlationId"),
    m: readString(value, "model"),
    n: readBoolean(value),
    o: readString(value, "operation"),
  };
}

function sameContext(
  a: TrustedExecutionContext,
  b: TrustedExecutionContext
): boolean {
  return (
    a.rc === b.rc &&
    a.n === b.n &&
    a.cs === b.cs &&
    a.m === b.m &&
    a.o === b.o &&
    a.id === b.id &&
    a.ig === b.ig &&
    a.ec === b.ec &&
    a.tp === b.tp
  );
}

function readString(
  value: QueryExecutionContext | undefined,
  key: keyof QueryExecutionContext
): string | undefined {
  const member = readProperty(value, key);
  return typeof member === "string" ? member : undefined;
}

function readBoolean(
  value: QueryExecutionContext | undefined
): boolean | undefined {
  const member = readProperty(value, "named");
  return typeof member === "boolean" ? member : undefined;
}

function readProperty(value: unknown, key: PropertyKey): unknown {
  if ((typeof value !== "object" && typeof value !== "function") || !value) {
    return undefined;
  }
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}
