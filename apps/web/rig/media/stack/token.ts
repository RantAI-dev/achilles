import { createHmac } from 'node:crypto';
import type { ServerKeys } from './recipe.ts';

export interface Grants {
  room: string;
  /** True when absent. */
  roomJoin?: boolean;
  canPublish?: boolean;
  canSubscribe?: boolean;
  canPublishData?: boolean;
  hidden?: boolean;
  recorder?: boolean;
}

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

const signed = (keys: ServerKeys, claims: object): string => {
  const body = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ iss: keys.key, ...claims })}`;
  return `${body}.${createHmac('sha256', keys.secret).update(body).digest('base64url')}`;
};

export interface TokenClaims {
  name?: string;
  metadata?: string;
  attributes?: Record<string, string>;
}

/** A LiveKit access token for one person, signed with the made-up key of this stack. */
export function joinToken(
  keys: ServerKeys, who: string, grants: Grants, now = Date.now(), claims?: TokenClaims, lifeSeconds = 3600,
): string {
  const seconds = Math.floor(now / 1000);
  return signed(keys, {
    sub: who,
    name: claims?.name ?? who,
    ...(claims?.metadata !== undefined ? { metadata: claims.metadata } : {}),
    ...(claims?.attributes !== undefined ? { attributes: claims.attributes } : {}),
    nbf: seconds - 10,
    exp: seconds + lifeSeconds,
    video: { roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true, ...grants },
  });
}

const HOUR_MS = 3_600_000;

/** Ways in which a token is not good enough to join, and one in which it is. */
export type TokenKind = 'good' | 'signed with another secret' | 'over' | 'not valid yet' | 'without the right to join' | 'none';

export function tokenOf(kind: TokenKind, keys: ServerKeys, who: string, grants: Grants, now = Date.now()): string | null {
  switch (kind) {
    case 'good':
      return joinToken(keys, who, grants, now);
    case 'signed with another secret':
      return joinToken({ ...keys, secret: [...keys.secret].reverse().join('') }, who, grants, now);
    // Far from now, because a server may forgive a clock that is a minute off.
    case 'over':
      return joinToken(keys, who, grants, now - 2 * HOUR_MS);
    case 'not valid yet':
      return joinToken(keys, who, grants, now + 2 * HOUR_MS);
    case 'without the right to join':
      return joinToken(keys, who, { ...grants, roomJoin: false }, now);
    case 'none':
      return null;
  }
}

/** What our server may do in one call: look after one room, make and delete rooms, or list them. */
export type ServiceGrant = { roomAdmin: true; room: string } | { roomCreate: true } | { roomList: true };

/** A token for one call to the room service. Like that of our server it names nobody and lasts a minute. */
export function serviceToken(keys: ServerKeys, video: ServiceGrant, now = Date.now()): string {
  const seconds = Math.floor(now / 1000);
  return signed(keys, { nbf: seconds, exp: seconds + 60, video });
}
