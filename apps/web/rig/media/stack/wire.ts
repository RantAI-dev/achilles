import type { Address, WireCommands } from '../wire/protocol.ts';
import type { DriverLink } from './driverLink.ts';
import type { ServerKeys } from './recipe.ts';
import { joinToken, tokenOf, type Grants, type TokenKind } from './token.ts';

/** The people without a browser. Their tokens are made here, like those of everybody. */
export const wireOf = (link: DriverLink, keys: ServerKeys, server: string) => ({
  /** Address of the server on the closed network. */
  server,
  join: (who: string, grants: Grants, needs: Omit<WireCommands['join']['needs'], 'token'>) =>
    link.wire(who, 'join', { ...needs, token: joinToken(keys, who, grants) }),
  knock: (who: string, grants: Grants, kind: TokenKind, address: Address, at: 'join' | 'check') =>
    link.wire(who, 'knock', { address, at, about: kind, token: tokenOf(kind, keys, who, grants) }),
  answers: (who: string, on: boolean) => link.wire(who, 'answers', { on }),
  subscribe: (who: string, tracks: string[]) => link.wire(who, 'subscribe', { tracks }),
  leave: (who: string) => link.wire(who, 'leave', {}),
});

export type Wire = ReturnType<typeof wireOf>;
