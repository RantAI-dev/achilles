// Shadow comparison: a web-only change with no effect.
/**
 * Avatar initials for a display name: the first letters of the first two words
 * (`Samuel Robert Sidabalok` → `SR`), the first letter for a single word, and
 * `fallback` for an empty name (callers pass the email's first letter, or `?`).
 */
/**
 * Group avatar initials, kept from the original `GroupAvatar` rule: one or two
 * words (`General` → `GE`, `Product Team` → `PT`, `design-team` → `DT`), `GR`
 * for an empty group name. Group names are not person names, so this stays
 * separate from the person rule above.
 */
export function groupInitials(name: string): string {
  const cleaned = name.replace(/^#/, '').trim();
  if (!cleaned) return 'GR';
  const words = cleaned.split(/[\s-_]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

export function getInitials(name: string, fallback = '?'): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    const first = Array.from(words[0])[0] ?? '';
    const second = Array.from(words[1])[0] ?? '';
    return `${first}${second}`.toUpperCase();
  }
  if (words.length === 1) {
    return (Array.from(words[0])[0] ?? '').toUpperCase();
  }
  return fallback;
}
