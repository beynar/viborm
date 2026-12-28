/**
 * An answer as JSON text that keeps what JSON drops: a `Date`, a `bigint`,
 * bytes and a Decimal are tagged, and members keep their order, so equal texts
 * are equal answers. A child process and its test each write theirs with it.
 */
export function portable(value) {
  if (value === undefined) return { $: "undefined" };
  if (value === null || typeof value !== "object")
    return typeof value === "bigint" ? { $: "bigint", v: `${value}` } : value;
  if (value instanceof Date) return { $: "date", v: value.toISOString() };
  if (value instanceof Uint8Array)
    return { $: "bytes", v: Buffer.from(value).toString("hex") };
  if (Array.isArray(value)) return value.map(portable);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    return { $: "decimal", v: String(value) };
  return Object.fromEntries(
    Object.entries(value).map(([key, member]) => [key, portable(member)])
  );
}

/** Reads {@link portable}'s form back; a Decimal as its text, which every input takes. */
export function restored(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(restored);
  switch (value.$) {
    case undefined:
      return Object.fromEntries(
        Object.entries(value).map(([key, member]) => [key, restored(member)])
      );
    case "undefined":
      return undefined;
    case "bigint":
      return BigInt(value.v);
    case "date":
      return new Date(value.v);
    case "bytes":
      return new Uint8Array(Buffer.from(value.v, "hex"));
    default:
      return value.v;
  }
}
