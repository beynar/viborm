/**
 * The one reader of a document with read-gated members, apart from
 * `decoder.ts` so that only a client that gates a field carries it.
 */
import {
  type GatedDocumentCompiler,
  own,
  providerDocument,
  providerJson,
  providerMembers,
  refuseResult,
} from "./decoder";

type Input = Record<string, unknown>;

/**
 * A document with read-gated members (K5), out of line from the plain
 * reader: its gates are read first, once per row, and each gated member is
 * written only where its gate holds; where it does not, a member the caller
 * named fails the read, and any other is left out (the row's shape
 * changes, so the document is always a new object). `refuse` raises the error
 * of a member named at a path, which its caller owns.
 */
export function gatedDocument(
  refuse: (path: string) => never
): GatedDocumentCompiler {
  return (readGate, shape, fields, readers, columns, members) => {
    const gates = shape.gates!;
    const gated = fields.map((field) => {
      const member = shape.gated![field];
      return member && { ...member, at: gates.indexOf(member.gate) };
    });
    // Where a row holds each member, then each gate: by name in a record, by
    // position in an array, at -1 where the statement carries no such column.
    const keys = [...fields, ...gates].map((name, index) => {
      if (columns) return columns.lastIndexOf(name);
      return members ? index : name;
    });
    // A driver's own array has no hole; a document's takes nothing from a prototype.
    const cell = columns
      ? (row: object, index: number) => (row as Input)[keys[index]!]
      : (row: object, index: number) => own(row, keys[index]!);
    return (value) => {
      // A positional row is an array: its driver asserted it. Only the count
      // carrier is never null, and it carries no gate.
      const row = columns
        ? (value as readonly unknown[])
        : members
          ? providerMembers(value, keys.length)
          : providerDocument(providerJson(value));
      if (row === null) return null;
      if (row === undefined)
        refuseResult("row", "a requested document is not a provider row");
      const held = gates.map((_, index) =>
        readGate(cell(row, fields.length + index))
      );
      const document: Input = {};
      for (let index = 0; index < fields.length; index++) {
        const field = fields[index]!;
        const member = gated[index];
        if (member && held[member.at] !== true) {
          if (member.refused !== undefined) refuse(member.refused);
          continue;
        }
        document[field] = readers[index]!(cell(row, index));
      }
      return document;
    };
  };
}
