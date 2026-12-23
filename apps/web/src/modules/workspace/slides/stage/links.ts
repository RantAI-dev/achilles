const OPENS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

/** The address as the browser will read it, or `null` for one that must not become a link. */
export function safeHref(href: string): string | null {
  try {
    const url = new URL(href);
    return OPENS.has(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}
