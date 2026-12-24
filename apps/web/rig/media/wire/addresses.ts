import { joinParameters, joinRequest, type Description } from './messages.ts';
import type { Address } from './protocol.ts';

/** The addresses the client library makes from that of the server: one to join, one to ask why it could not. */
export function addressOf(server: string, address: Address, at: 'join' | 'check', token: string | null, offer?: Description): URL {
  const url = new URL(server);
  url.pathname = `/rtc${address === 'ours' ? '/v1' : ''}${at === 'check' ? '/validate' : ''}`;
  if (token !== null) url.searchParams.set('access_token', token);
  if (address === 'ours') url.searchParams.set('join_request', joinRequest(offer));
  else for (const [name, value] of Object.entries(joinParameters)) url.searchParams.set(name, value);
  return url;
}
