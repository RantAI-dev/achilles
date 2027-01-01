/**
 * Everything that decides whether a track of this person is on its sender: the gate at the senders (senderGate.ts), the
 * waits (sendingPause.ts), and the order and the switches of the devices (publishOrder.ts).
 *
 * This file names no LiveKit types, for the reason given in screenShareConfig.ts.
 */
import type { KeptTracks } from './keptTracks';
import { publishTracksInOrder } from './publishOrder';
import { createSenderGate, type SenderGate } from './senderGate';
import { createSendingPause } from './sendingPause';

export function createSending(
  room: object, events: Parameters<typeof createSendingPause>[1], mayPublish: () => boolean, kept: KeptTracks
): ReturnType<typeof createSendingPause> & Pick<SenderGate, 'emptyTurnedOff' | 'stopTurnedOff' | 'isStopped'> {
  // The gate comes first, so that it knows a sender before anyone else empties it.
  const gate = createSenderGate(
    room, (source) => tracks.isOff(source), (source) => tracks.isSwitching(source) && !tracks.isOff(source)
  );
  const pause = createSendingPause(room, events, {
    gate,
    beforeResume: () => tracks.askAgain(),
    isReplaced: kept.isWaiting,
    isSwitching: (source) => tracks.isSwitching(source),
  });
  const tracks = publishTracksInOrder(room, mayPublish, kept, gate);
  return { ...pause, emptyTurnedOff: gate.emptyTurnedOff, stopTurnedOff: gate.stopTurnedOff, isStopped: gate.isStopped };
}
