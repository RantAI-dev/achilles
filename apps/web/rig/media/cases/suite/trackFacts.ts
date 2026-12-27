import { NUMBERS } from '../cast.ts';
import { states } from '../checks.ts';
import { joinAnswerOf, newsOf, type ToldTrack } from '../signals.ts';
import { NotTested, type Case, type Look } from '../types.ts';

const ARRIVE_MS = 8000;
const SAME_SHAPE = 'early update and late join answer report the same track facts';
const MATCHES_EXPECTED = 'camera and shared screen match the expected LiveKit track shapes';

const QUALITY_ORDER: Record<string, number> = { LOW: 0, MEDIUM: 1, HIGH: 2 };

const sortLayers = (layers: readonly { quality: string; width: number; height: number; bitrate: number; spatialLayer?: number; rid?: string }[]) =>
  layers
    .map(({ quality, width, height, bitrate, spatialLayer, rid }) => ({
      quality,
      width,
      height,
      bitrate,
      spatialLayer: spatialLayer ?? 0,
      rid: rid ?? '',
    }))
    .sort((a, b) => (QUALITY_ORDER[a.quality] ?? 99) - (QUALITY_ORDER[b.quality] ?? 99) || a.quality.localeCompare(b.quality));

/** Strip run-dependent identifiers so early updates and late join answers can be compared. */
export function normalizeTrack(track: ToldTrack) {
  const layers = sortLayers(track.layers ?? []);
  const codecs = (track.codecs ?? []).map(({ mimeType, videoLayerMode, layers: codecLayers }) => ({
    mimeType: mimeType.toLowerCase(),
    videoLayerMode: videoLayerMode ?? '',
    layers: sortLayers(codecLayers ?? []),
  }));
  return {
    type: track.type,
    source: track.source,
    width: track.width ?? 0,
    height: track.height ?? 0,
    simulcast: Boolean(track.simulcast),
    mimeType: track.mimeType.toLowerCase(),
    hasMid: Boolean(track.mid),
    stream: track.stream ?? '',
    layers,
    codecs,
  };
}

/** Expected shapes matching LiveKit 1.14.1 for 1280x720 camera and 1920x1080 screen share. */
export const EXPECTED_TRACKS = {
  CAMERA: {
    type: 'VIDEO',
    source: 'CAMERA',
    width: 1280,
    height: 720,
    simulcast: true,
    mimeType: 'video/vp8',
    hasMid: true,
    stream: 'camera',
    layers: [
      { quality: 'LOW', width: 320, height: 180, bitrate: 160000, spatialLayer: 0, rid: 'q' },
      { quality: 'MEDIUM', width: 640, height: 360, bitrate: 450000, spatialLayer: 1, rid: 'h' },
      { quality: 'HIGH', width: 1280, height: 720, bitrate: 1700000, spatialLayer: 2, rid: 'f' },
    ],
    codecs: [
      {
        mimeType: 'video/vp8',
        videoLayerMode: 'ONE_SPATIAL_LAYER_PER_STREAM',
        layers: [
          { quality: 'LOW', width: 320, height: 180, bitrate: 160000, spatialLayer: 0, rid: 'q' },
          { quality: 'MEDIUM', width: 640, height: 360, bitrate: 450000, spatialLayer: 1, rid: 'h' },
          { quality: 'HIGH', width: 1280, height: 720, bitrate: 1700000, spatialLayer: 2, rid: 'f' },
        ],
      },
    ],
  },
  SCREEN_SHARE: {
    type: 'VIDEO',
    source: 'SCREEN_SHARE',
    width: 1920,
    height: 1080,
    simulcast: true,
    mimeType: 'video/vp8',
    hasMid: true,
    stream: 'screen',
    layers: [
      { quality: 'LOW', width: 960, height: 540, bitrate: 625000, spatialLayer: 0, rid: 'q' },
      { quality: 'MEDIUM', width: 1920, height: 1080, bitrate: 2500000, spatialLayer: 1, rid: 'h' },
    ],
    codecs: [
      {
        mimeType: 'video/vp8',
        videoLayerMode: 'ONE_SPATIAL_LAYER_PER_STREAM',
        layers: [
          { quality: 'LOW', width: 960, height: 540, bitrate: 625000, spatialLayer: 0, rid: 'q' },
          { quality: 'MEDIUM', width: 1920, height: 1080, bitrate: 2500000, spatialLayer: 1, rid: 'h' },
        ],
      },
    ],
  },
};

const trackMap = (tracks: readonly ToldTrack[]) =>
  new Map(tracks.filter((t) => t.source === 'CAMERA' || t.source === 'SCREEN_SHARE').map((t) => [t.source, normalizeTrack(t)]));

export const trackFacts: Case = {
  name: 'track-facts',
  says: 'Track info for a three-layer camera and a shared screen matches between an early update and a late join answer and has the expected LiveKit shape.',
  people: ['ana'],
  seconds: 18,
  broken: {
    what: 'the camera simulcast flag is flipped in the late join answer',
    fails: SAME_SHAPE,
    event: (e) => {
      if (e.k !== 'state' || e.who !== 'cleo' || e.name !== 'signal.join') return e;
      const others = ((e.detail?.otherParticipants ?? []) as { identity: string; tracks: ToldTrack[] }[]).map((p) =>
        p.identity === 'ana'
          ? { ...p, tracks: p.tracks.map((t) => (t.source === 'CAMERA' ? { ...t, simulcast: !t.simulcast } : t)) }
          : p);
      return { ...e, detail: { ...e.detail, otherParticipants: others } };
    },
  },
  async run({ step, join, tell, until, lasts, pageOf, waitFor, wired, room }) {
    await step('ben joins early without a browser, ana joins and publishes camera and screen', async () => {
      // A page says which browser it is when it loads, and the one from before this case is not in its events.
      await tell('ana', 'reload', {});
      await pageOf('ana');
      await wired.join('ben', { address: 'older' });
      await join('ana', { room });
      await Promise.all([
        tell('ana', 'publish', { source: 'camera', person: NUMBERS.ana, size: 'product' }),
        tell('ana', 'publish', { source: 'screen_share', person: NUMBERS.ana, size: 'screen' }),
      ]);
    });

    let agent = '';
    await waitFor(1000, ({ events }) => {
      agent = String(states(events, 'ana', 'page').at(-1)?.detail?.agent ?? '');
      return agent !== '';
    });
    if (!agent) throw new NotTested('browser name was empty');
    if (agent.includes('Firefox')) throw new NotTested('the expected values are those of Chrome, Firefox sends other layers');

    let early = new Map<string, ReturnType<typeof normalizeTrack>>();
    const readEarly: Look = (seen) => {
      const updates = newsOf(seen, 'ben', 'ana');
      const raw = updates.at(-1)?.tracks ?? [];
      if (raw.length > 0 && raw.length !== 2) return [`ben sees ${raw.length} track(s) for ana, expected 2`];
      early = trackMap(raw);
      return early.has('CAMERA') && early.has('SCREEN_SHARE') ? [] : [`ben has [${[...early.keys()].join(', ')}]`];
    };
    await until('ben receives both tracks of ana in updates', 'ben', ARRIVE_MS, readEarly);
    await lasts('ben track updates settle for 2 s', 'ben', 2000, readEarly);

    await step('cleo joins late without a browser', () => wired.join('cleo', { address: 'older' }).then(() => {}));
    let late = new Map<string, ReturnType<typeof normalizeTrack>>();
    await until('cleo receives both tracks in her join answer', 'cleo', ARRIVE_MS, (seen) => {
      const ana = joinAnswerOf(seen, 'cleo')?.otherParticipants.find((p) => p.identity === 'ana');
      const raw = ana?.tracks ?? [];
      if (raw.length > 0 && raw.length !== 2) return [`cleo sees ${raw.length} track(s) for ana, expected 2`];
      late = trackMap(raw);
      return late.has('CAMERA') && late.has('SCREEN_SHARE') ? [] : [`cleo has [${[...late.keys()].join(', ')}]`];
    });

    await until(SAME_SHAPE, 'cleo', 1000, () => {
      const problems: string[] = [];
      for (const source of ['CAMERA', 'SCREEN_SHARE'] as const) {
        const a = JSON.stringify(early.get(source));
        const b = JSON.stringify(late.get(source));
        if (a !== b) problems.push(`${source} differs: early=${a} late=${b}`);
      }
      return problems;
    });

    const checkExpected: Look = () => {
      const problems: string[] = [];
      for (const source of ['CAMERA', 'SCREEN_SHARE'] as const) {
        const actual = late.get(source);
        const expected = EXPECTED_TRACKS[source];
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          problems.push(`${source} actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
        }
      }
      return problems;
    };
    await until(MATCHES_EXPECTED, 'cleo', 1000, checkExpected);
  },
};
