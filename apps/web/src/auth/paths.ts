export type MatchedAuthRoute =
  | { kind: 'login' }
  | { kind: 'invite'; token: string }
  | { kind: 'reset-password'; token: string };

const LOGIN_RE = /^\/login\/?$/i;
const INVITE_RE = /^\/invite\/([^/]+)\/?$/i;
const RESET_RE = /^\/reset-password\/([^/]+)\/?$/i;

/**
 * Matches `/login`, `/invite/:token`, and `/reset-password/:token` (case-insensitive prefix,
 * at most one trailing slash, token preserved verbatim).
 */
export function matchAuthRoute(pathname: string): MatchedAuthRoute | null {
  if (LOGIN_RE.test(pathname)) {
    return { kind: 'login' };
  }
  const inviteMatch = INVITE_RE.exec(pathname);
  if (inviteMatch) {
    return { kind: 'invite', token: inviteMatch[1] };
  }
  const resetMatch = RESET_RE.exec(pathname);
  if (resetMatch) {
    return { kind: 'reset-password', token: resetMatch[1] };
  }
  return null;
}

/** Builds the `/login?next=...` redirect target for an unauthenticated location. */
export function loginPathFor(location: { pathname: string; search: string }): string {
  return `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const PROBE_ORIGIN = 'http://next.invalid';

/**
 * Validates the `next` query parameter so redirects stay on same-origin non-auth paths.
 */
export function safeNextPath(search: string): string {
  const rawNext = new URLSearchParams(search).get('next');
  if (
    !rawNext ||
    !rawNext.startsWith('/') ||
    rawNext.startsWith('//') ||
    rawNext.startsWith('/\\') ||
    // URL parsing drops tab, LF and CR, so "/\t/evil.com" would become "//evil.com".
    CONTROL_CHAR_RE.test(rawNext)
  ) {
    return '/';
  }
  const resolved = new URL(rawNext, PROBE_ORIGIN);
  if (resolved.origin !== PROBE_ORIGIN || matchAuthRoute(resolved.pathname) !== null) {
    return '/';
  }
  return rawNext;
}
