/** What may follow a closed bracket or a cell reference in a formula: the end or an operator. */
const GOES_ON = /^\s*(?:$|[-+*/^&=<>:%])/;
/** After the sign: a quoted sheet name, a function call or a cell reference. */
const NAMED = /^(?:'(?:[^']|'')+'!|[A-Za-z_][A-Za-z0-9_.]*\(|\$?[A-Za-z]{1,3}\$?\d{1,7}(?=\s*(?:$|[-+*/^&=<>:%])))/;

/** Where the bracket that closes the first character of `text` is, or -1. Quoted brackets do not count. */
function closingBracket(text: string): number {
  let depth = 0;
  let quote = '';
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    // A doubled quote inside quotes closes them and opens them again.
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return at;
    }
  }
  return -1;
}

function bracketed(rest: string): boolean {
  const end = closingBracket(rest);
  if (end < 0) return false;
  const after = rest.slice(end + 1);
  // `+(62) 812 3456` and `+(62)-812-3456` are telephone numbers.
  if (/^[\d\s]*$/.test(rest.slice(1, end)) && /^[\d\s\-.()]*$/.test(after)) return false;
  return GOES_ON.test(after);
}

/** Whether a text that starts with a sign is a formula, as Excel takes one without `=`. */
export function isSignedFormula(text: string): boolean {
  if (text[0] !== '+' && text[0] !== '-') return false;
  const rest = text.slice(1);
  return rest[0] === '(' ? bracketed(rest) : NAMED.test(rest);
}
