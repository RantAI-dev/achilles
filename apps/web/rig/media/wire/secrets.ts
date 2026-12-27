import type { Told } from './messages.ts';

/** Fields that let somebody in: a new token for this person, and the logins of a relay. */
const SECRET = ['token', 'credential', 'turnPassword'];
/**
 * The login of a connection, in the lines of a description and of a candidate, and in a candidate written as JSON.
 * The last one is a login in the address of a relay.
 */
const LOGINS = [
  /(\bice-(?:pwd|ufrag):)[^\s"\\]+/gi, /( ufrag )[^\s"\\]+/gi, /("usernameFragment"\s*:\s*")(?:[^"\\]|\\.)*/g,
  /(\bturns?:)[^\s"\\@]+(?=@)/gi,
];

/** In whatever field a text comes, and also when it is no whole description or candidate. */
export const cutText = (text: string): string => LOGINS.reduce((left, login) => left.replace(login, '$1<secret>'), text);

const cut = (value: unknown): unknown => {
  if (typeof value === 'string') return cutText(value);
  if (Array.isArray(value)) return value.map(cut);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([name, inside]) => [name, SECRET.includes(name) ? '<secret>' : cut(inside)]));
};

/** A message as it may be written down. */
export const withoutSecrets = ({ name, detail }: Told): Record<string, unknown> =>
  name === 'refreshToken' ? { value: '<secret>' } : (cut(detail) as Record<string, unknown>);
