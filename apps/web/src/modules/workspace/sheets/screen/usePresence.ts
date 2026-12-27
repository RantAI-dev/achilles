/** Sends where this person is and keeps where the others are. */
import { useLayoutEffect, useRef } from 'react';
import type { DocSession } from '../../../../lib/docSync/types';
import type { Controller } from './controller';
import { ownPresence, readPresence } from './sheetPresence';

const LIVE = ['live', 'draining'];

export function usePresence(controller: Controller, session: DocSession): void {
  const sent = useRef('null');

  useLayoutEffect(() => {
    const { peers } = controller;
    const offPeers = session.onAwareness((peer) => {
      const place = readPresence(peer);
      if (!place) {
        if (!peers.delete(peer.connId)) return;
      } else if (JSON.stringify(peers.get(peer.connId)) === JSON.stringify(place)) return;
      else peers.set(peer.connId, place);
      controller.emit();
    });
    // While the connection is down nobody says that they left; all are told again on joining.
    const offPhase = session.subscribe(() => {
      if (LIVE.includes(session.getSnapshot().phase) || peers.size === 0) return;
      peers.clear();
      controller.emit();
    });
    return () => {
      offPeers();
      offPhase();
      peers.clear();
      sent.current = 'null';
      session.setAwareness(null);
    };
  }, [controller, session]);

  useLayoutEffect(() => {
    if (!controller.workbook) return;
    const state = ownPresence(controller.view(), controller.selection());
    const next = JSON.stringify(state);
    if (next === sent.current) return;
    sent.current = next;
    session.setAwareness(state);
  });
}
