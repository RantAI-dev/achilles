/* Tells the others where this person is, and keeps where they are. */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DocSession } from '../../../../lib/docSync/types';
import { fitted, readPresence, type Person, type Presence } from './presence';

/** While the connection is down nobody says that they left; all are told again on joining. */
const LIVE = ['live', 'draining'];
const MAX_NAME = 80;

export type Send = (part: Partial<Presence>) => void;

/** Parts add up until the next frame, which sends them once. `undefined` takes a part away. */
function useSend(session: DocSession): Send {
  const held = useRef<Partial<Presence>>({});
  const frame = useRef(0);
  const sent = useRef('null');

  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      if (sent.current === 'null') return;
      sent.current = 'null';
      session.setAwareness(null);
    },
    [session],
  );

  return useCallback(
    (part) => {
      held.current = { ...held.current, ...part };
      frame.current ||= requestAnimationFrame(() => {
        frame.current = 0;
        const { page, ...rest } = held.current;
        const state = page === undefined ? null : fitted({ page, ...rest });
        // Too large even when cut down: the others keep what they have.
        if (page !== undefined && !state) return;
        const next = JSON.stringify(state);
        if (next === sent.current) return;
        sent.current = next;
        session.setAwareness(state as Record<string, unknown> | null);
      });
    },
    [session],
  );
}

export function usePresence(session: DocSession): { people: ReadonlyMap<string, Person>; send: Send } {
  const [people, setPeople] = useState<ReadonlyMap<string, Person>>(new Map());

  useEffect(() => {
    const offPeers = session.onAwareness(({ connId, userId, displayName, state }) => {
      const at = readPresence(state);
      setPeople((held) => {
        if (!at && !held.has(connId)) return held;
        const next = new Map(held);
        if (at) next.set(connId, { connId, userId, name: [...displayName].slice(0, MAX_NAME).join(''), at });
        else next.delete(connId);
        return next;
      });
    });
    const offPhase = session.subscribe(() => {
      if (!LIVE.includes(session.getSnapshot().phase)) setPeople((held) => (held.size ? new Map() : held));
    });
    return () => {
      offPeers();
      offPhase();
    };
  }, [session]);

  return { people, send: useSend(session) };
}
