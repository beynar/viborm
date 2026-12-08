/** Read the one-dimensional `{a,b,"c"}` text spelling emitted for scalar arrays. */
export function readArrayLiteralText(
  text: string
): (string | null)[] | undefined {
  if (!(text.startsWith("{") && text.endsWith("}"))) return;
  if (text === "{}") return [];
  const values: (string | null)[] = [];
  const end = text.length - 1;
  let cursor = 1;
  while (cursor < end) {
    let value = "";
    const quoted = text[cursor] === '"';
    if (quoted) cursor++;
    let closed = !quoted;
    let escaped = false;
    while (cursor < end) {
      const character = text[cursor++];
      if (character === "\\") {
        if (cursor >= end) return;
        escaped = true;
        value += text.charAt(cursor++);
      } else if (quoted && character === '"') {
        closed = true;
        break;
      } else if (!quoted && character === ",") {
        cursor--;
        break;
      } else if (
        !quoted &&
        (character === "{" || character === "}" || character === '"')
      )
        return;
      else value += character;
    }
    if (!closed) return;
    values.push(
      !(quoted || escaped) && value.toUpperCase() === "NULL" ? null : value
    );
    if (cursor === end) return values;
    if (text[cursor++] !== "," || cursor === end) return;
  }
}
