import type { Room } from 'livekit-client';

interface Signalling {
  sendAddTrack(request: unknown): Promise<void>;
}

/**
 * Loses the signalling right after the server was asked for the next track, before its answer is here.
 * A break that a command makes from outside comes before the question or after the answer.
 */
export function loseSignalWhenAsking(room: Room, lost: () => void) {
  const { client } = (room as unknown as { engine: { client: Signalling } }).engine;
  const { sendAddTrack } = client;
  client.sendAddTrack = async (request) => {
    client.sendAddTrack = sendAddTrack;
    await sendAddTrack.call(client, request);
    lost();
    await room.simulateScenario('signal-reconnect');
  };
}
