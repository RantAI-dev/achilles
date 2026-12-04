// serde's derived Deserialize rejects a request body that names a struct field twice ("duplicate
// field"), and the server's middleware turns that into 400. JSON.parse keeps the last value instead,
// so the demo looks for a repeated key in the top-level object itself. Nested objects are skipped:
// they deserialize into maps or values, where serde keeps the last value too.

/** Whether the top-level object of a valid JSON text names the same key twice. */
export function hasDuplicateTopLevelKey(text: string): boolean {
  const seen = new Set<string>();
  let depth = 0;
  let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      if (depth === 1 && expectKey) {
        const key = JSON.parse(text.slice(i, end + 1)) as string;
        if (seen.has(key)) return true;
        seen.add(key);
        expectKey = false;
      }
      i = end;
    } else if (ch === '{' || ch === '[') {
      depth++;
      expectKey = depth === 1 && ch === '{';
    } else if (ch === '}' || ch === ']') {
      depth--;
    } else if (ch === ',' && depth === 1) {
      expectKey = true;
    }
  }
  return false;
}
