import type { Room } from 'livekit-client';
import type { Commands } from '../driver/protocol.ts';

interface Signalling {
  sendAddTrack(request: unknown): Promise<void>;
  onLocalTrackPublished?(answer: unknown): void;
}

/**
 * Loses the signalling once in the middle of the next publish. A break that a command makes from outside
 * comes before the server was asked for the track, or after everything is done.
 */
export function loseSignalWhilePublishing(room: Room, when: NonNullable<Commands['publish']['needs']['loseSignal']>, lost: () => void) {
  const { client } = (room as unknown as { engine: { client: Signalling } }).engine;
  const lose = () => {
    lost();
    void room.simulateScenario('signal-reconnect');
  };
  if (when === 'asked') {
    const { sendAddTrack } = client;
    client.sendAddTrack = async (request) => {
      client.sendAddTrack = sendAddTrack;
      await sendAddTrack.call(client, request);
      lose();
    };
    return;
  }
  const { onLocalTrackPublished } = client;
  client.onLocalTrackPublished = (answer) => {
    client.onLocalTrackPublished = onLocalTrackPublished;
    onLocalTrackPublished?.call(client, answer);
    lose();
  };
}
