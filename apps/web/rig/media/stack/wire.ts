import type { Address, WireCommands } from '../wire/protocol.ts';
import type { DriverLink } from './driverLink.ts';
import type { ServerKeys } from './recipe.ts';
import { joinToken, tokenOf, type Grants, type TokenClaims, type TokenKind } from './token.ts';

/** The people without a browser. Their tokens are made here, like those of everybody. */
export const wireOf = (link: DriverLink, keys: ServerKeys, server: string) => ({
  /** Address of the server on the closed network. */
  server,
  join: (who: string, grants: Grants, needs: Omit<WireCommands['join']['needs'], 'token'>, as = who, claims?: TokenClaims) =>
    link.wire(who, 'join', { ...needs, token: joinToken(keys, as, grants, undefined, claims) }),
  knock: (who: string, grants: Grants, kind: TokenKind, address: Address, at: 'join' | 'check') =>
    link.wire(who, 'knock', { address, at, about: kind, token: tokenOf(kind, keys, who, grants) }),
  answers: (who: string, on: boolean) => link.wire(who, 'answers', { on }),
  subscribe: (who: string, tracks: string[]) => link.wire(who, 'subscribe', { tracks }),
  settings: (who: string, tracks: string[], size: { width: number; height: number; quality?: 'LOW' | 'MEDIUM' | 'HIGH' }) =>
    link.wire(who, 'settings', { tracks, ...size }),
  announce: (who: string, cid: string, kind?: 'audio' | 'video', source?: 'camera' | 'microphone') =>
    link.wire(who, 'announce', { cid, kind, source }),
  leave: (who: string) => link.wire(who, 'leave', {}),
});

export type Wire = ReturnType<typeof wireOf>;
