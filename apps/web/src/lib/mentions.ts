const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether `body` @mentions `name` as a whole word: `@alex` and `@Alex,` count, but `@alexander`
 * and the `@alex` inside `sam@alex.dev` do not. Letters from any script count as word characters.
 */
export function mentionsName(body: string, name: string): boolean {
  const n = name.trim();
  if (!n) return false;
  // A consumed prefix rather than a lookbehind, which Safari before 16.4 cannot parse.
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_.@-])@${escape(n)}(?![\\p{L}\\p{N}_-])`, 'iu').test(body);
}
