// The session gives every track it publishes to publishOrder.ts, with its own answer whether the
// devices are held. The room is the real client's, joined without a server.
import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { MediaConnectOptions } from '../mediaSession';

const realClient = { ...(await import('livekit-client')) };
realClient.setLogLevel('silent');

const published: string[] = [];
let participant: { publish(track: object): Promise<unknown> };

class JoinedRoom extends realClient.Room {
  constructor(options?: object) {
    super(options);
    const done = async () => undefined;
    Object.assign(this, { connect: done, disconnect: done });
    Object.assign(this.localParticipant, {
      publish: async (track: { id: string }) => { published.push(track.id); return { trackSid: track.id }; },
      publishData: done,
      setMicrophoneEnabled: done,
      setCameraEnabled: done,
      setScreenShareEnabled: done,
    });
    participant = this.localParticipant as unknown as typeof participant;
  }
}
mock.module('livekit-client', () => ({ ...realClient, Room: JoinedRoom }));
afterAll(() => { mock.module('livekit-client', () => realClient); });

const { createLiveKitAdapter } = await import('../livekitSession');

const track = (id: string) => ({ id, kind: 'video', source: id, sender: {}, mediaStreamTrack: { id }, stop() {} });
const join = (options: Partial<MediaConnectOptions> = {}) =>
  createLiveKitAdapter().connect({
    serverUrl: 'wss://media.test', token: 'token', identity: 'alex-morgan', userId: 'user-1', meetingId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01',
    micOn: true, cameraOn: true, ...options,
  });

describe('the order of tracks in a joined room', () => {
  beforeEach(() => { published.length = 0; });

  it('publishes a second video after the first is confirmed, in a joined room', async () => {
    const session = await join();
    for (const id of ['camera', 'screen_share']) void participant.publish(track(id));
    await Bun.sleep(20);
    expect(published).toEqual(['camera']);
    await session.leave();
  });

  it('does not publish a track while the session holds the devices', async () => {
    let held = false;
    const session = await join({ suppressAutoPublishIfRecording: true, isRecordingConsented: () => !held });
    held = true;
    await participant.publish(track('camera'));
    expect(published).toEqual([]);
    held = false;
    await participant.publish(track('camera'));
    expect(published).toEqual(['camera']);
    await session.leave();
  });
});
