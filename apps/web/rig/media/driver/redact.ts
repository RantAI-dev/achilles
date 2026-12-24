/** A signed token starts with `eyJ`, the base64 of `{"`. Three parts, so that ordinary base64 stays. */
const TOKEN = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;

/** Cuts tokens, and the given secrets, out of a text before it is written or printed. */
export function redact(text: string, secrets: readonly string[] = []): string {
  let clean = text.replace(TOKEN, '<token>');
  for (const secret of secrets) clean = clean.replaceAll(secret, '<secret>');
  return clean;
}
