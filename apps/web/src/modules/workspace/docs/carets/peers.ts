// Who else is in a document, as far as its awareness frames tell.
import type { DocRole, DocSession, PeerAwareness } from '../../../../lib/docSync/types';
import { readCursor, sameCursor, type CaretCursor } from './cursorState';

export interface Peer {
  connId: string;
  userId: string;
  name: string;
  role: DocRole;
  cursor: CaretCursor | null;
  /** When the caret last moved, by the clock and as a count for those of one moment. */
  movedAt: number;
  moved: number;
  /** Which of two connections of one person said something new last. */
  heard: number;
}

export interface Peers {
  /** In the order they appeared. The same array until something changes. */
  list(): readonly Peer[];
  subscribe(run: () => void): () => void;
}

// One per session and as long as it: a screen that opens a session again gets no second copy from the server.
const bySession = new WeakMap<DocSession, Peers>();

function createPeers(session: DocSession, now: () => number): Peers {
  const byConn = new Map<string, Peer>();
  const listeners = new Set<() => void>();
  let list: readonly Peer[] = [];
  let moves = 0;
  let news = 0;

  const changed = () => {
    list = [...byConn.values()];
    for (const run of [...listeners]) run();
  };

  // Name, user and role come from the server's envelope. Of the state only the cursor is read.
  session.onAwareness(({ connId, userId, displayName: name, role, state }: PeerAwareness) => {
    if (state === null) {
      if (byConn.delete(connId)) changed();
      return;
    }
    const held = byConn.get(connId);
    const cursor = readCursor(state);
    const moved = cursor !== null && (!held?.cursor || !sameCursor(held.cursor, cursor));
    const known = held && held.userId === userId && held.name === name && held.role === role;
    if (known && !moved && !!cursor === !!held.cursor) return;
    byConn.set(connId, {
      connId,
      userId,
      name,
      role,
      cursor,
      movedAt: moved ? now() : (held?.movedAt ?? 0),
      moved: moved ? ++moves : (held?.moved ?? 0),
      heard: ++news,
    });
    changed();
  });

  // Without a socket nothing says who left. The server sends everyone again after the next join.
  session.subscribe(() => {
    const { phase } = session.getSnapshot();
    if (phase === 'live' || phase === 'draining' || byConn.size === 0) return;
    byConn.clear();
    changed();
  });

  return {
    list: () => list,
    subscribe(run) {
      listeners.add(run);
      return () => listeners.delete(run);
    },
  };
}

export function peersOf(session: DocSession, now: () => number = Date.now): Peers {
  let peers = bySession.get(session);
  if (!peers) {
    peers = createPeers(session, now);
    bySession.set(session, peers);
  }
  return peers;
}
