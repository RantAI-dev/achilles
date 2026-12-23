/** The other people who have the document open, each once. */
import { useEffect, useState } from 'react';
import type { DocSession, PeerAwareness } from '../../../../lib/docSync/types';

export interface Here {
  userId: string;
  name: string;
}

export function useHere(session: DocSession, selfId: string): Here[] {
  const [connections, setConnections] = useState<readonly PeerAwareness[]>([]);
  useEffect(() => {
    const held = new Map<string, PeerAwareness>();
    const show = () => setConnections([...held.values()]);
    const offPeers = session.onAwareness((peer) => {
      if (peer.state !== null) held.set(peer.connId, peer);
      else if (!held.delete(peer.connId)) return;
      show();
    });
    // While the connection is down nobody says that they left; all are told again on joining.
    const offPhase = session.subscribe(() => {
      const { phase } = session.getSnapshot();
      if (phase === 'live' || phase === 'draining' || held.size === 0) return;
      held.clear();
      show();
    });
    return () => {
      offPeers();
      offPhase();
    };
  }, [session]);
  const people = new Map<string, Here>();
  for (const { userId, displayName } of connections) {
    if (userId !== selfId && !people.has(userId)) people.set(userId, { userId, name: displayName });
  }
  return [...people.values()];
}
