import { describe, expect, test } from 'bun:test';
import { trackFacts } from '../suite/trackFacts.ts';
import type { ToldTrack } from '../signals.ts';
import { play } from './call.ts';

describe('track-facts', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(trackFacts)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(trackFacts, {}, true)).toMatchObject({ result: 'pass', check: trackFacts.broken.fails });
  });

  test('fails when a track layer bitrate differs from expected', async () => {
    const out = await play(trackFacts, {
      event: (e) => {
        if (e.k !== 'state' || e.name !== 'signal.update' && e.name !== 'signal.join') return e;
        const patch = (tracks: ToldTrack[]) =>
          tracks.map((t) =>
            t.source === 'CAMERA'
              ? { ...t, layers: t.layers?.map((l) => (l.quality === 'LOW' ? { ...l, bitrate: 99999 } : l)) }
              : t);
        if (e.name === 'signal.update') {
          const participants = ((e.detail?.participants ?? []) as { identity: string; tracks: ToldTrack[] }[]).map((p) =>
            p.identity === 'ana' ? { ...p, tracks: patch(p.tracks) } : p);
          return { ...e, detail: { ...e.detail, participants } };
        }
        const others = ((e.detail?.otherParticipants ?? []) as { identity: string; tracks: ToldTrack[] }[]).map((p) =>
          p.identity === 'ana' ? { ...p, tracks: patch(p.tracks) } : p);
        return { ...e, detail: { ...e.detail, otherParticipants: others } };
      },
    });
    expect(out.result).toBe('fail');
    expect(out.check).toBe('camera and shared screen match the expected LiveKit track shapes');
  });
});
