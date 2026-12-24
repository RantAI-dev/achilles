import type { Stack } from '../stack/stack.ts';
import type { Grants, TokenKind } from '../stack/token.ts';
import type { Address, WireCommands } from '../wire/protocol.ts';
import type { Name } from './cast.ts';

/** The people of a case without a browser, all of them in its room. */
export function wiredOf(stack: Stack, room: string) {
  const inside = new Set<Name>();
  return {
    /** Resolves with the answer to the join. By default with the address of our product. */
    join(who: Name, needs: Partial<Omit<WireCommands['join']['needs'], 'token'>> = {}, grants: Partial<Grants> = {}) {
      inside.add(who);
      return stack.wire.join(who, { room, ...grants }, { address: 'ours', ...needs });
    },
    /** The status with which a token is received. Nobody is in the room afterwards who was not before. */
    knock: async (who: Name, kind: TokenKind, address: Address, at: 'join' | 'check') =>
      (await stack.wire.knock(who, { room }, kind, address, at)).status,
    answers: (who: Name, on: boolean) => stack.wire.answers(who, on),
    subscribe: (who: Name, tracks: string[]) => stack.wire.subscribe(who, tracks),
    leave: (who: Name) => stack.wire.leave(who),
    /** Address of the server on the closed network. */
    server: () => stack.wire.server,
    everyoneLeaves: async () => void (await Promise.all([...inside].map((who) => stack.wire.leave(who)))),
  };
}

export type Wired = ReturnType<typeof wiredOf>;
