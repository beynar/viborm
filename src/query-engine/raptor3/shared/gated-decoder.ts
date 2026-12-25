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
  type Reader,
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
  refuse: (path: string) => never,
  ...[
    readGate,
    shape,
    fields,
    readers,
    columns,
    members,
  ]: Parameters<GatedDocumentCompiler>
): Reader {
  const gates = shape.gates!;
  const gated = fields.map((field) => shape.gated![field]);
  const gateIndex = gated.map((member) =>
    member === undefined ? -1 : gates.indexOf(member.gate)
  );
  const positions = columns && [
    ...fields.map((field) => columns.lastIndexOf(field)),
    ...gates.map((gate) => columns.lastIndexOf(gate)),
  ];
  const cell = (source: unknown, index: number, key: string): unknown => {
    // A document carried as an array holds its members then its gates, each
    // read as its OWN cell: a hole takes nothing from a prototype.
    if (members)
      return Object.hasOwn(source as unknown[], index)
        ? (source as unknown[])[index]
        : undefined;
    // Without columns a source row is a record, with them an array of cells.
    if (positions === undefined) return own(source as Input, key);
    // A column the statement does not carry is at -1, where no row has a cell.
    return (source as unknown[])[positions[index]!];
  };
  return (value) => {
    let source: unknown = value;
    // A positional row is an array: its driver asserted it. Only the count
    // carrier is never null, and it carries no gate.
    if (!positions) {
      source = members
        ? providerMembers(value, fields.length + gates.length)
        : providerDocument(providerJson(value));
      if (source === null) return null;
      if (source === undefined)
        refuseResult("row", "a requested document is not a provider row");
    }
    const held = gates.map((gate, index) =>
      readGate(cell(source, fields.length + index, gate))
    );
    const document: Input = {};
    for (let index = 0; index < fields.length; index++) {
      const field = fields[index]!;
      const gate = gateIndex[index]!;
      if (gate >= 0 && held[gate] !== true) {
        const refused = gated[index]!.refused;
        if (refused !== undefined) refuse(refused);
        continue;
      }
      document[field] = readers[index]!(cell(source, index, field));
    }
    return document;
  };
}
