// Call only after JSON.parse has validated the document's syntax. Complete
// string tokens prevent structural characters inside strings from affecting depth.
export function uniqueTopLevelFields(text, duplicateMessage) {
  const fields = new Map();
  let depth = 0;
  let previous;
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]:]/g)) {
    const [token] = match;
    if (token === '{' || token === '[') depth++;
    else if (token === '}' || token === ']') depth--;
    else if (token === ':' && depth === 1) {
      const key = JSON.parse(previous);
      if (fields.has(key)) throw new SyntaxError(duplicateMessage);
      fields.set(key, match.index + 1);
    }
    previous = token;
  }
  return fields;
}
