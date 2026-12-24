import { createHmac } from 'node:crypto';
import type { ServerKeys } from './recipe.ts';

export interface Grants {
  room: string;
  canPublish?: boolean;
  canSubscribe?: boolean;
  canPublishData?: boolean;
  hidden?: boolean;
  recorder?: boolean;
}

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A LiveKit access token for one person, signed with the made-up key of this stack. */
export function joinToken(keys: ServerKeys, who: string, grants: Grants, now = Date.now()): string {
  const seconds = Math.floor(now / 1000);
  const body = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({
    iss: keys.key,
    sub: who,
    name: who,
    nbf: seconds - 10,
    exp: seconds + 3600,
    video: { roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true, ...grants },
  })}`;
  return `${body}.${createHmac('sha256', keys.secret).update(body).digest('base64url')}`;
}
