import { describe, expect, it } from 'bun:test';
import { RemoteTrackPublication, Track, TrackEvent, VideoQuality } from 'livekit-client';
import { createCameraQualityRule } from '../cameraQualityRule';
import type { ShownConnectionQuality } from '../connectionQuality';

const lk = {
  Track: { Source: { Camera: 'camera' } },
  VideoQuality: { LOW: 0, HIGH: 2 },
} as const;

function publication(source: string) {
  const calls: Array<number | string> = [];
  let quality: number | undefined;
  return {
    source,
    calls,
    // Like the real client: HIGH until a quality was asked for, and again after dimensions.
    get videoQuality(): number {
      return quality ?? lk.VideoQuality.HIGH;
    },
    setVideoQuality(asked: number) {
      quality = asked;
      calls.push(asked);
    },
    setVideoDimensions({ width, height }: { width: number; height: number }) {
      quality = undefined;
      calls.push(`${width}x${height}`);
    },
  };
}

type FakePublication = ReturnType<typeof publication>;

function participant(...publications: FakePublication[]) {
  return { trackPublications: new Map(publications.map((p, i) => [`TR_${i}`, p])) };
}

function setup(...participants: ReturnType<typeof participant>[]) {
  const room = { remoteParticipants: new Map(participants.map((p, i) => [`person-${i}`, p])) };
  const own: { quality: ShownConnectionQuality | undefined } = { quality: undefined };
  const rule = createCameraQualityRule(lk, room, () => own.quality);
  const report = (quality: ShownConnectionQuality | undefined) => {
    own.quality = quality;
    rule.apply();
  };
  return { room, rule, report };
}

describe('createCameraQualityRule', () => {
  it('asks for low quality of every remote camera on a poor link, and of nothing else', () => {
    const first = publication('camera');
    const second = publication('camera');
    const others = [publication('screen_share'), publication('microphone'), publication('screen_share_audio')];
    const { report } = setup(participant(first, ...others), participant(second));

    report('poor');

    expect(first.calls).toEqual([0]);
    expect(second.calls).toEqual([0]);
    expect(others.map((p) => p.calls)).toEqual([[], [], []]);
  });

  it('treats a lost link like a poor one', () => {
    const camera = publication('camera');
    const { report } = setup(participant(camera));

    report('lost');

    expect(camera.calls).toEqual([0]);
  });

  it('lifts the limit once when the own link has recovered, without asking for high quality', () => {
    const camera = publication('camera');
    const { report, rule } = setup(participant(camera));

    report('poor');
    report(undefined);
    rule.apply();

    expect(camera.calls).toEqual([0, '1920x1080']);
  });

  it('gives a camera that arrives on a poor link low quality at once', () => {
    const { room, report } = setup();
    report('poor');

    const late = publication('camera');
    room.remoteParticipants.set('late', participant(late));
    report('poor');

    expect(late.calls).toEqual([0]);
  });

  it('asks nothing for a camera that arrives on a good link', () => {
    const { room, rule } = setup();
    const camera = publication('camera');
    room.remoteParticipants.set('late', participant(camera));

    rule.apply();

    expect(camera.calls).toEqual([]);
  });

  it('does not repeat a request that has not changed', () => {
    const camera = publication('camera');
    const { report } = setup(participant(camera));

    report('poor');
    report('poor');
    report('lost');

    expect(camera.calls).toEqual([0]);
  });
});

describe('camera quality rule with the client publication', () => {
  it('sends the tile size again after recovery for a camera with no high layer', () => {
    const info = {
      sid: 'TR_camera',
      name: 'camera',
      source: 1,
      width: 640,
      height: 480,
      simulcast: true,
      layers: [
        { quality: VideoQuality.LOW, width: 320, height: 240 },
        { quality: VideoQuality.MEDIUM, width: 640, height: 480 },
      ],
    };
    const camera = new RemoteTrackPublication(Track.Kind.Video, info as never, true);
    const sent: Array<{ width: number; height: number; quality: VideoQuality }> = [];
    camera.on(TrackEvent.UpdateSettings, (settings) => sent.push(settings));
    const listeners = new Map<string, (value: unknown) => void>();
    camera.setTrack({
      kind: Track.Kind.Video,
      isLocal: false,
      on: (event: string, listener: (value: unknown) => void) => listeners.set(event, listener),
    } as never);
    listeners.get(TrackEvent.VideoDimensionsChanged)?.({ width: 200, height: 112 });
    let own: ShownConnectionQuality | undefined = 'poor';
    const room = { remoteParticipants: new Map([['jordan', { trackPublications: new Map([['TR_camera', camera]]) }]]) };
    const rule = createCameraQualityRule({ Track, VideoQuality }, room, () => own);

    rule.apply();
    own = undefined;
    sent.length = 0;
    rule.apply();

    expect(sent.map((s) => [s.width, s.height, s.quality])).toEqual([[200, 112, VideoQuality.LOW]]);
  });
});
