const BOUNDARY_BEFORE = /[\s(\['"“]/;
const BOUNDARY_AFTER = /[\s.,;:!?)\]}'"”]/;

function isTokenBoundaryBefore(text: string, index: number): boolean {
  return index === 0 || BOUNDARY_BEFORE.test(text[index - 1] ?? '');
}

function isTokenBoundaryAfter(text: string, endIndex: number): boolean {
  return endIndex === text.length || BOUNDARY_AFTER.test(text[endIndex] ?? '');
}

function hasMentionToken(text: string, token: string): boolean {
  let pos = 0;
  while (pos <= text.length - token.length) {
    const idx = text.indexOf(token, pos);
    if (idx === -1) return false;
    if (isTokenBoundaryBefore(text, idx) && isTokenBoundaryAfter(text, idx + token.length)) {
      return true;
    }
    pos = idx + 1;
  }
  return false;
}

/** Returns true when `@all` appears as a mention token in `text`. */
export function hasMentionAllInText(text: string): boolean {
  return hasMentionToken(text, '@all');
}
