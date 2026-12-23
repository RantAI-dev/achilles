const OPENS = new Set(['http:', 'https:', 'mailto:', 'tel:']);
/** Stands for the app's own origin while a path is read; no real address is on it. */
const OWN = 'https://own.invalid';

/** A path on this origin that begins with one slash. */
function ownPath(href: string): string | null {
  const url = new URL(href, OWN);
  const path = url.pathname + url.search + url.hash;
  // The parser drops tabs and folds dots, either of which can leave `//host`: another origin.
  return /^\/[/\\]/.test(href) || url.origin !== OWN || path.startsWith('//') ? null : path;
}

/** The address as the browser will read it, or `null` for one that must not become a link. */
export function safeHref(href: string): string | null {
  try {
    if (href.startsWith('/')) return ownPath(href);
    const url = new URL(href);
    return OPENS.has(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}
