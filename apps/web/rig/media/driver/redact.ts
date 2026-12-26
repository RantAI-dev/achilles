/**
 * A line that was cut in two goes on in the next line, where `docker logs -t` puts its time stamp first. Only a
 * break with a token character behind it counts, so that the words of the next line are not taken along.
 */
const BREAK = String.raw`(?:\r?\n(?:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d) )?(?=[\w%.-]))`;
const DOT = String.raw`(?:${BREAK})?(?:\.|%2[Ee])(?:${BREAK})?`;
const PART = String.raw`(?:[\w-]|${BREAK})+`;
/**
 * A signed token starts with `eyJ`, the base64 of `{"`. Three parts, so that ordinary base64 stays. A signature
 * has at least 43 characters, so a break is only followed inside those: what comes after them is not needed.
 */
const TOKEN = new RegExp(String.raw`eyJ(?:[\w-]|${BREAK})*${DOT}${PART}${DOT}(?:[\w-](?:${BREAK})?){1,42}[\w-]*`, 'g');
/** Values that are a key whatever they look like. A bare `token=` in a sentence is left alone. */
const IN_QUERY = /((?:\b(?:access_token|join_request)|[?&]token)=)[^&\s"'#<>\\]+/g;
const AUTHORIZATION =
  /(\bauthorization["']?\]?[ \t]*[:=][ \t]*\[?["']?(?:(?:bearer|basic|token|digest)[ \t]+)?)(?!(?:bearer|basic|token|digest)\b)[^\s"',;&<>\]\\}]+/gi;

/** Cuts tokens, and the given secrets, out of a text before it is written or printed. */
export function redact(text: string, secrets: readonly string[] = []): string {
  let clean = text.replace(TOKEN, '<token>').replace(IN_QUERY, '$1<token>').replace(AUTHORIZATION, '$1<token>');
  for (const secret of secrets) clean = clean.replaceAll(secret, '<secret>');
  return clean;
}
