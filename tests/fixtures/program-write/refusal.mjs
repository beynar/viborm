/** What a caller tells one refusal of a program's from another by. */
export function refusalOf({ code, model, operation, message, path, meta }) {
  if (meta?.gatedField) return { gated: path };
  if (code === "NOT_FOUND") return { code, model, operation };
  if (code === "FORBIDDEN")
    return { code, model, operation, reason: meta.reason };
  return { code, message, relation: path };
}
