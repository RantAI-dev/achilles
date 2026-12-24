import { describe, expect, it } from 'bun:test';
import { createCameraQualityRule } from '../cameraQualityRule';
import type { ShownConnectionQuality } from '../connectionQuality';

const lk = {
  Track: { Source: { Camera: 'camera' } },
  VideoQuality: { LOW: 0, HIGH: 2 },
} as const;

function publication(source: string) {
  const calls: number[] = [];
  return {
    source,
    calls,
    // Like the real client: HIGH until a quality was asked for.
    get videoQuality(): number {
      return calls.at(-1) ?? lk.VideoQuality.HIGH;
    },
    setVideoQuality(quality: number) {
      calls.push(quality);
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

  it('goes back to high quality when the own link has recovered', () => {
    const camera = publication('camera');
    const { report } = setup(participant(camera));

    report('poor');
    report(undefined);

    expect(camera.calls).toEqual([0, 2]);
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
