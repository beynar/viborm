/** What a caller tells one refusal of a program's from another by. */
export const refusalOf = ({ code, model, operation, message, path }) =>
  code === "NOT_FOUND"
    ? { code, model, operation }
    : { code, message, relation: path };
