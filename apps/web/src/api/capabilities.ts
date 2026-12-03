/**
 * The server names whole modules in `capabilities`; `admin` also backs the Admin tabs the server
 * serves (`admin.users`, `admin.teams`). Keeps the input order, then the added keys, without repeats.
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
  if (seen.has('admin')) {
    for (const extra of ['admin.users', 'admin.teams']) {
      if (!seen.has(extra)) {
        seen.add(extra);
        out.push(extra);
      }
    }
  }
  return out;
}
