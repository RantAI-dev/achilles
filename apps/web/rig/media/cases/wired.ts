import type { Stack } from '../stack/stack.ts';
import type { Grants, TokenClaims, TokenKind } from '../stack/token.ts';
import type { Address, WireCommands } from '../wire/protocol.ts';
import type { Name } from './cast.ts';
import type { Setup } from './types.ts';

/** The people of a case without a browser, all of them in its room. */
export function wiredOf(stack: Stack, room: string) {
  const inside = new Set<Name>();
  return {
    /** Resolves with the answer to the join. By default with the address of our product. */
    join(
      who: Name,
      needs: Partial<Omit<WireCommands['join']['needs'], 'token'>> = {},
      grants: Partial<Grants> = {},
      as?: string,
      claims?: TokenClaims,
    ) {
      inside.add(who);
      return stack.wire.join(who, { room, ...grants }, { address: 'ours', ...needs }, as, claims);
    },
    /** Only asks whether a token is taken, which is told as an event. A good one would open the door for a moment. */
    knock: (who: Name, kind: TokenKind, address: Address, at: 'join' | 'check') => stack.wire.knock(who, { room }, kind, address, at),
    answers: (who: Name, on: boolean) => stack.wire.answers(who, on),
    subscribe: (who: Name, tracks: string[]) => stack.wire.subscribe(who, tracks),
    settings: (who: Name, tracks: string[], size: { width: number; height: number; quality?: 'LOW' | 'MEDIUM' | 'HIGH' }) =>
      stack.wire.settings(who, tracks, size),
    announce: (who: Name, cid: string, kind?: 'audio' | 'video', source?: 'camera' | 'microphone') =>
      stack.wire.announce(who, cid, kind, source),
    senders: (count: number) => stack.senders(room, count),
    leave: (who: Name) => stack.wire.leave(who),
    /** Address of the server on the closed network. */
    server: () => stack.wire.server,
    everyoneLeaves: async () => void (await Promise.all([...inside].map((who) => stack.wire.leave(who)))),
  };
}

export type Wired = ReturnType<typeof wiredOf>;

/** The stack of the cases in which nobody has a browser. Without this they would share one that starts some. */
export const NOBODY: Setup = { why: 'nobody has a browser' };
