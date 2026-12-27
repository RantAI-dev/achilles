// A track that is turned off while it waits for its turn is not announced. Runs the real client up
// to its own `publish` call, because the client decides what a second call for a device does.
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createPublishingClient, installFakeMediaClasses } from './publishingClient';

let removeFakes = (): void => undefined;
beforeAll(() => { removeFakes = installFakeMediaClasses(); });
afterAll(() => removeFakes());

const DEVICES = [
  { name: 'share', first: 'camera', own: ['screen_share', 'screen_share_audio'], turn: 'setScreenShareEnabled' },
  { name: 'camera', first: 'screen_share', own: ['camera'], turn: 'setCameraEnabled' },
  { name: 'microphone', first: 'screen_share_audio', own: ['microphone'], turn: 'setMicrophoneEnabled' },
] as const;

describe('a device turned off while its track waits', () => {
  for (const { name, first, own, turn } of DEVICES) {
    const waiting = async () => {
      const client = await createPublishingClient();
      await client.publish(first);
      if (name === 'share') await client.publish('microphone');
      const before = client.announced.length;
      const on = client.participant[turn](true);
      await Bun.sleep(20);
      expect(client.announced.length).toBe(before);
      const captured = () => client.captured.filter((track) => (own as readonly string[]).includes(track.source));
      return { client, on, captured, sent: () => client.announced.slice(before) };
    };

    it(`does not announce the ${name}, and stops its capture`, async () => {
      const { client, on, captured, sent } = await waiting();
      await client.participant[turn](false);
      await on;
      client.serverLists(first, 'microphone');
      await Bun.sleep(80);
      expect(sent()).toEqual([]);
      expect(captured().map((track) => track.mediaStreamTrack.readyState)).toEqual(own.map(() => 'ended'));
    });

    it(`announces the ${name} once when it is turned on again at once`, async () => {
      const { client, on, captured, sent } = await waiting();
      const off = client.participant[turn](false);
      const again = client.participant[turn](true);
      await Promise.all([off, on]);
      expect(sent()).toEqual([]);
      client.serverLists(first, 'microphone');
      await again;
      expect(sent().sort()).toEqual([...own].sort());
      const live = captured().filter((track) => track.mediaStreamTrack.readyState === 'live');
      expect(live.map((track) => track.source).sort()).toEqual([...own].sort());
      expect(live.some((track) => track.isMuted)).toBe(false);
    });
  }

  it('takes the sound of a share back when the share is turned off before the server has answered', async () => {
    const client = await createPublishingClient(undefined, { screen_share_audio: 200 });
    await client.publish('camera');
    const on = client.participant.setScreenShareEnabled(true);
    await Bun.sleep(20);
    expect(client.announced).toEqual(['camera', 'screen_share_audio']);
    await client.participant.setScreenShareEnabled(false);
    await on;
    await Bun.sleep(20);
    expect([...client.participant.trackPublications.keys()]).toEqual(['camera']);
    expect(client.captured.map((track) => track.mediaStreamTrack.readyState)).toEqual(['live', 'ended', 'ended']);
  });

  it('stays off when the last of three quick calls turns it off', async () => {
    const client = await createPublishingClient();
    await client.publish('screen_share');
    const { participant } = client;
    const calls = [true, false, true, false].map((on) => participant.setCameraEnabled(on));
    client.serverLists('screen_share');
    await Promise.all(calls);
    expect(client.announced).toEqual(['screen_share']);
    expect(client.captured.filter((track) => track.mediaStreamTrack.readyState === 'live').length).toBe(1);
  });

  it('turns off at once, not after the client has looked for the track for ten seconds', async () => {
    const client = await createPublishingClient();
    const on = client.participant.setCameraEnabled(true);
    const began = Date.now();
    await client.participant.setCameraEnabled(false);
    await on;
    expect(Date.now() - began).toBeLessThan(1000);
    expect(client.announced).toEqual([]);
  });
});

describe('a new connection while devices are held', () => {
  it('does not publish a running track again, and stops its capture', async () => {
    let held = false;
    const client = await createPublishingClient(() => !held);
    await client.publish('camera');
    await client.publish('microphone');
    client.announced.length = 0;
    held = true;
    await client.participant.republishAllTracks(undefined, false);
    expect(client.announced).toEqual([]);
    expect(client.captured.map((track) => track.mediaStreamTrack.readyState)).toEqual(['ended', 'ended']);
  });

  it('publishes a muted track again, still muted, so it can be turned on later', async () => {
    let held = false;
    const client = await createPublishingClient(() => !held);
    await client.publish('screen_share');
    await client.participant.setCameraEnabled(false);
    const camera = client.capture('camera');
    await camera.mute();
    camera.mediaStreamTrack.readyState = 'ended';
    client.serverLists('screen_share');
    await client.participant.publishTrack(camera, { source: 'camera' });
    client.announced.length = 0;
    client.serverLists();
    held = true;
    const again = client.participant.republishAllTracks(undefined, false);
    client.serverLists('screen_share');
    await again;
    expect(client.announced).toEqual(['camera']);
    expect(camera.isMuted).toBe(true);
  });
});
