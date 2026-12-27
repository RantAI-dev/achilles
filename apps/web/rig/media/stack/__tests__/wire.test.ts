import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import type { DriverLink } from '../driverLink.ts';
import { tokenOf, type TokenKind } from '../token.ts';
import { wireOf } from '../wire.ts';

const keys = { key: 'rig', secret: 'made up' };
const NOW = 1_800_000_000_000;

function read(kind: TokenKind) {
  const token = tokenOf(kind, keys, 'eli', { room: 'one' }, NOW)!;
  const [head, body, signature] = token.split('.');
  const claims = JSON.parse(Buffer.from(body!, 'base64url').toString()) as { iss: string; nbf: number; exp: number; video: { roomJoin: boolean } };
  const ours = signature === createHmac('sha256', keys.secret).update(`${head}.${body}`).digest('base64url');
  return { ours, begun: claims.nbf < NOW / 1000 - 5, going: claims.exp > NOW / 1000 + 5, joins: claims.video.roomJoin };
}

test('each kind of token is wrong in the one way it is named after', () => {
  const good = { ours: true, begun: true, going: true, joins: true };
  expect(read('good')).toEqual(good);
  expect(read('signed with another secret')).toEqual({ ...good, ours: false });
  expect(read('over')).toEqual({ ...good, going: false });
  expect(read('not valid yet')).toEqual({ ...good, begun: false });
  expect(read('without the right to join')).toEqual({ ...good, joins: false });
  expect(tokenOf('none', keys, 'eli', { room: 'one' }, NOW)).toBeNull();
});

test('somebody without a browser joins with a token of their own', async () => {
  const calls: [string, string, { token?: string }][] = [];
  const link = { wire: (...call: [string, string, object]) => Promise.resolve(void calls.push(call)) } as unknown as DriverLink;
  await wireOf(link, keys, '10.0.0.1').join('eli', { room: 'one' }, { address: 'ours' });
  const [who, what, { token }] = calls[0]!;
  const claims = JSON.parse(Buffer.from(token!.split('.')[1]!, 'base64url').toString()) as { sub: string; video: { room: string } };
  expect([who, what, claims.sub, claims.video.room]).toEqual(['eli', 'join', 'eli', 'one']);
});
