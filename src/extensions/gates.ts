/**
 * What a read of gated fields leaves to decoding: the fields a caller named,
 * marked at admission, and the document that leaves out or refuses what its
 * gates do not hold (K5). The engine decodes; `projection.ts` lowers.
 */
import { ValidationError } from "@errors";
import type { GatedDocumentCompiler } from "@query-engine/raptor3/shared/decoder";
import { gatedDocument as compileGatedDocument } from "@query-engine/raptor3/shared/gated-decoder";
import type { ResultRefusal } from "@query-engine/raptor3/shared/query";
import type { Operation } from "@query-engine/types";

/**
 * The selections a caller wrote, and the read-gated fields each names (K5):
 * admission marks them by identity, as `omit` and `include` desugar every
 * node into a `select` naming every scalar. A field a selection does not mark
 * is projected where its gate holds and left out elsewhere.
 */
export const namedGatedFields = new WeakMap<object, ReadonlySet<string>>();
const UNREADABLE = "is not readable on a returned row";
/**
 * A row the read returned lacks the gate of a field the caller named (K5,
 * OD-5): raised while decoding, after the statement and before any result.
 */
export class GatedFieldRefusal extends Error implements ResultRefusal {
  readonly path: string;
  constructor(path: string) {
    super(`The selected field at '${path}' ${UNREADABLE}`);
    this.path = path;
  }
  /** The `ValidationError` of `operation`, at the path the caller named. */
  refusal(operation: Operation, model: string): ValidationError {
    return new ValidationError(
      operation,
      [{ path: this.path, message: UNREADABLE }],
      { meta: { model } }
    );
  }
}
/** The engine's reader of a gated document, whose refusal is this module's. */
export const gatedDocument: GatedDocumentCompiler = (...document) =>
  compileGatedDocument(refuseNamed, ...document);

function refuseNamed(path: string): never {
  throw new GatedFieldRefusal(path);
}
