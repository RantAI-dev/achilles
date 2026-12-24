import type { Told } from './messages.ts';

/** Fields that let somebody in: a new token for this person, and the logins of a relay. */
const SECRET = ['token', 'credential', 'turnPassword'];

const cut = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(cut);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([name, inside]) => [name, SECRET.includes(name) ? '<secret>' : cut(inside)]));
};

/** A message as it may be written down. */
export const withoutSecrets = ({ name, detail }: Told): Record<string, unknown> =>
  name === 'refreshToken' ? { value: '<secret>' } : (cut(detail) as Record<string, unknown>);
