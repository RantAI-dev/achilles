/** Keys the web adds when the server sends the key on the left. */
const EXPANSIONS: Record<string, readonly string[]> = {
  // `admin` also backs the Admin tabs the server serves.
  admin: ['admin.users', 'admin.teams'],
  // The server's events suite backs the whole Calendar module (W3-2w).
  'calendar.events': ['calendar'],
};

/**
 * The server names whole modules in `capabilities`; some of them back more web keys (`EXPANSIONS`).
 * Keeps the input order, then the added keys, without repeats.
 */
export function expandCapabilities(caps: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const cap of caps) {
    if (!seen.has(cap)) {
      seen.add(cap);
      out.push(cap);
    }
  }
  for (const cap of [...out]) {
    for (const extra of Object.hasOwn(EXPANSIONS, cap) ? EXPANSIONS[cap] : []) {
      if (!seen.has(extra)) {
        seen.add(extra);
        out.push(extra);
      }
    }
  }
  return out;
}
