import { describe, expect, it } from 'bun:test';
import type { MediaParticipantState } from '../../../../api/media/mediaSession';
import {
  DEFAULT_STAGE_VIEW,
  computeStageLayout,
  fitGrid,
  fitRect,
  stripPlacement,
  type StageViewState,
} from '../stageLayout';

function person(identity: string, extra: Partial<MediaParticipantState> = {}): MediaParticipantState {
  return {
    identity,
    userId: identity,
    isLocal: false,
    micOn: true,
    cameraOn: true,
    screenSharing: false,
    isSpeaking: false,
    handRaised: false,
    ...extra,
  };
}

const me = person('me', { isLocal: true });
const ana = person('ana');
const budi = person('budi');
const citra = person('citra');
const speaker: StageViewState = { mode: 'speaker', pinnedIdentity: null, hideSelf: false };
const ids = (ps: MediaParticipantState[]) => ps.map((p) => p.identity);

describe('computeStageLayout', () => {
  it('is empty with nobody on the stage', () => {
    expect(computeStageLayout({ participants: [], view: DEFAULT_STAGE_VIEW, lastSpeakerIdentity: null })).toEqual({
      kind: 'empty',
    });
  });

  it('gallery shows everyone in order', () => {
    const layout = computeStageLayout({ participants: [me, ana, budi], view: DEFAULT_STAGE_VIEW, lastSpeakerIdentity: null });
    expect(layout.kind).toBe('gallery');
    if (layout.kind === 'gallery') expect(ids(layout.tiles)).toEqual(['me', 'ana', 'budi']);
  });

  it('hide self drops the local tile, but never when the user is alone', () => {
    const view = { ...DEFAULT_STAGE_VIEW, hideSelf: true };
    const layout = computeStageLayout({ participants: [me, ana], view, lastSpeakerIdentity: null });
    if (layout.kind !== 'gallery') throw new Error(layout.kind);
    expect(ids(layout.tiles)).toEqual(['ana']);
    const alone = computeStageLayout({ participants: [me], view, lastSpeakerIdentity: null });
    if (alone.kind !== 'gallery') throw new Error(alone.kind);
    expect(ids(alone.tiles)).toEqual(['me']);
  });

  it('speaker view puts the speaking remote in the main area and the rest in the strip', () => {
    const layout = computeStageLayout({
      participants: [me, ana, { ...budi, isSpeaking: true }],
      view: speaker,
      lastSpeakerIdentity: 'ana',
    });
    if (layout.kind !== 'speaker') throw new Error(layout.kind);
    expect(layout.main.identity).toBe('budi');
    expect(ids(layout.strip)).toEqual(['me', 'ana']);
  });

  it('speaker view keeps the last speaker when nobody speaks, and ignores the local user speaking', () => {
    const layout = computeStageLayout({
      participants: [{ ...me, isSpeaking: true }, ana, budi],
      view: speaker,
      lastSpeakerIdentity: 'budi',
    });
    if (layout.kind !== 'speaker') throw new Error(layout.kind);
    expect(layout.main.identity).toBe('budi');
  });

  it('speaker view falls back to the first remote', () => {
    const layout = computeStageLayout({ participants: [me, ana, budi], view: speaker, lastSpeakerIdentity: null });
    if (layout.kind !== 'speaker') throw new Error(layout.kind);
    expect(layout.main.identity).toBe('ana');
  });

  it('a pinned person takes the main area over the speaker, in both modes', () => {
    for (const mode of ['speaker', 'gallery'] as const) {
      const layout = computeStageLayout({
        participants: [me, ana, { ...budi, isSpeaking: true }, citra],
        view: { mode, pinnedIdentity: 'citra', hideSelf: false },
        lastSpeakerIdentity: 'budi',
      });
      if (layout.kind !== 'speaker') throw new Error(`${mode}: ${layout.kind}`);
      expect(layout.main.identity).toBe('citra');
      expect(ids(layout.strip)).toEqual(['me', 'ana', 'budi']);
    }
  });

  it('a pin on someone who left is ignored', () => {
    const layout = computeStageLayout({
      participants: [me, ana],
      view: { mode: 'gallery', pinnedIdentity: 'gone', hideSelf: false },
      lastSpeakerIdentity: null,
    });
    expect(layout.kind).toBe('gallery');
  });

  it('a shared screen takes the main area with every person in the strip', () => {
    const layout = computeStageLayout({
      participants: [me, { ...ana, screenSharing: true }, budi],
      view: DEFAULT_STAGE_VIEW,
      lastSpeakerIdentity: null,
    });
    if (layout.kind !== 'screen') throw new Error(layout.kind);
    expect(layout.screen.identity).toBe('ana');
    expect(ids(layout.strip)).toEqual(['me', 'ana', 'budi']);
  });

  it('a remote screen wins over the local one unless the local one is pinned', () => {
    const participants = [{ ...me, screenSharing: true }, { ...ana, screenSharing: true }];
    const remote = computeStageLayout({ participants, view: DEFAULT_STAGE_VIEW, lastSpeakerIdentity: null });
    if (remote.kind !== 'screen') throw new Error(remote.kind);
    expect(remote.screen.identity).toBe('ana');
    const pinned = computeStageLayout({
      participants,
      view: { ...DEFAULT_STAGE_VIEW, pinnedIdentity: 'me' },
      lastSpeakerIdentity: null,
    });
    if (pinned.kind !== 'screen') throw new Error(pinned.kind);
    expect(pinned.screen.identity).toBe('me');
  });
});

describe('fitGrid', () => {
  const cases: Array<[number, number, number, number]> = [
    // count, width, height, expected cols
    [1, 1280, 720, 1],
    [2, 1280, 720, 2],
    [4, 1280, 720, 2],
    [5, 1280, 720, 3],
    [9, 1280, 720, 3],
    [25, 1280, 720, 5],
    [2, 390, 700, 1],
    [5, 390, 700, 1],
    [9, 390, 700, 2],
  ];
  for (const [count, w, h, cols] of cases) {
    it(`${count} tiles in ${w}x${h} use ${cols} columns`, () => {
      const fit = fitGrid(count, w, h);
      expect(fit.cols).toBe(cols);
      expect(fit.rows).toBe(Math.ceil(count / cols));
      expect(Math.abs(fit.tileWidth / fit.tileHeight - 16 / 9)).toBeLessThan(0.01);
      expect(fit.tileWidth * fit.cols + 8 * (fit.cols - 1)).toBeLessThanOrEqual(w + 0.001);
      expect(fit.tileHeight * fit.rows + 8 * (fit.rows - 1)).toBeLessThanOrEqual(h + 0.001);
    });
  }

  it('falls back to a square-ish grid with no measured size', () => {
    expect(fitGrid(5, 0, 0)).toEqual({ cols: 3, rows: 2, tileWidth: 0, tileHeight: 0 });
  });

  it('returns an empty grid for no tiles', () => {
    expect(fitGrid(0, 800, 600).cols).toBe(0);
  });
});

describe('fitRect and stripPlacement', () => {
  it('keeps the aspect ratio inside the box', () => {
    expect(fitRect(1600, 600, 16 / 9)).toEqual({ width: 600 * (16 / 9), height: 600 });
    expect(fitRect(400, 900, 4 / 3)).toEqual({ width: 400, height: 300 });
    expect(fitRect(0, 900, 4 / 3)).toEqual({ width: 0, height: 0 });
  });

  it('puts the strip right on wide stages and below on narrow ones', () => {
    expect(stripPlacement(1280, 720)).toBe('right');
    expect(stripPlacement(390, 700)).toBe('bottom');
    expect(stripPlacement(1000, 1000)).toBe('bottom');
  });
});
