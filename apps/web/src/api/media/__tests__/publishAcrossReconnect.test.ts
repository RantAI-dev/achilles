// A device that is switched on right before a full reconnect. The client holds its track back until the
// connection is there again, which can be long after the call that turned the device off has ended.
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createPublishingClient, installFakeMediaClasses } from './publishingClient';

let removeFakes = (): void => undefined;
beforeAll(() => { removeFakes = installFakeMediaClasses(); });
afterAll(() => removeFakes());

/** What the client's participant keeps to itself about a reconnect, and its wait for a track on its way. */
interface Inside {
  handleReconnecting(): void;
  handleReconnected(): void;
  waitForPendingPublicationOfSource(source: string): Promise<unknown>;
}

const DEVICES = [
  { name: 'camera', own: ['camera'], turn: 'setCameraEnabled' },
  { name: 'microphone', own: ['microphone'], turn: 'setMicrophoneEnabled' },
  { name: 'share', own: ['screen_share', 'screen_share_audio'], turn: 'setScreenShareEnabled' },
] as const;

describe('a device switched on just before a full reconnect', () => {
  for (const { name, own, turn } of DEVICES) {
    const cutWhileTurningOn = async () => {
      const client = await createPublishingClient();
      const inside = client.participant as unknown as Inside;
      inside.handleReconnecting();
      const on = client.participant[turn](true);
      await Bun.sleep(5);
      expect([client.captured.length, client.announced]).toEqual([own.length, []]);
      return { ...client, inside, on };
    };

    it(`does not publish the ${name} afterwards when it was turned off during the cut`, async () => {
      const { participant, inside, on, announced, captured } = await cutWhileTurningOn();
      // The client looks for a track on its way for ten seconds, and a cut can last longer.
      inside.waitForPendingPublicationOfSource = async () => undefined;
      await participant[turn](false);
      inside.handleReconnected();
      await on;
      expect(announced).toEqual([]);
      expect(captured.map((track) => track.mediaStreamTrack.readyState)).toEqual(own.map(() => 'ended'));
    });

    it(`publishes the ${name} afterwards when nobody turned it off`, async () => {
      const { inside, on, announced } = await cutWhileTurningOn();
      inside.handleReconnected();
      await on;
      expect(announced.toSorted()).toEqual([...own].sort());
    });
  }
});
