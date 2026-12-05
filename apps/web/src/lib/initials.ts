/**
 * Avatar initials for a display name: the first letters of the first two words
 * (`Samuel Robert Sidabalok` → `SR`), the first letter for a single word, and
 * `fallback` for an empty name (callers pass the email's first letter, or `?`).
 */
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
