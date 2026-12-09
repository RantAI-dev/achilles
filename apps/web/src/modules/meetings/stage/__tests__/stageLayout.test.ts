import { describe, expect, it } from 'bun:test';
import type { MediaParticipantState } from '../../../../api/media/mediaSession';
import {
  DEFAULT_STAGE_VIEW,
  MAX_GRID_TILES,
  maxGridTiles,
  computeStageLayout,
  fitGrid,
  fitRect,
  floatingSelfWidth,
  galleryPositions,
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
const gallery: StageViewState = { mode: 'gallery', pinnedIdentity: null, hideSelf: false };
const ids = (ps: MediaParticipantState[]) => ps.map((p) => p.identity);

describe('computeStageLayout', () => {
  it('is empty with nobody on the stage', () => {
    expect(computeStageLayout({ participants: [], view: DEFAULT_STAGE_VIEW, lastSpeakerIdentity: null })).toEqual({
      kind: 'empty',
    });
  });

  it('defaults to auto', () => {
    expect(DEFAULT_STAGE_VIEW).toEqual({ mode: 'auto', pinnedIdentity: null, hideSelf: false });
  });

  it('auto shows two people as the other person large with a floating self view', () => {
    const layout = computeStageLayout({ participants: [me, ana], view: DEFAULT_STAGE_VIEW, lastSpeakerIdentity: null });
    if (layout.kind !== 'speaker') throw new Error(layout.kind);
    expect(layout.main.identity).toBe('ana');
    expect(layout.strip).toEqual([]);
    expect(layout.floatingSelf?.identity).toBe('me');
  });

  it('auto shows the user alone in the main area', () => {
    const layout = computeStageLayout({ participants: [me], view: DEFAULT_STAGE_VIEW, lastSpeakerIdentity: null });
    if (layout.kind !== 'speaker') throw new Error(layout.kind);
    expect(layout.main.identity).toBe('me');
    expect(layout.floatingSelf).toBeNull();
  });

  it('auto shows three or more people as a gallery', () => {
    const layout = computeStageLayout({ participants: [me, ana, budi], view: DEFAULT_STAGE_VIEW, lastSpeakerIdentity: null });
    expect(layout.kind).toBe('gallery');
  });

  it('auto with hide self and two people shows only the other person', () => {
    const layout = computeStageLayout({
      participants: [me, ana],
      view: { ...DEFAULT_STAGE_VIEW, hideSelf: true },
      lastSpeakerIdentity: null,
    });
    if (layout.kind !== 'speaker') throw new Error(layout.kind);
    expect(layout.main.identity).toBe('ana');
    expect(layout.floatingSelf).toBeNull();
  });

  it('pinning yourself with two people puts you large and the other person in the strip', () => {
    const layout = computeStageLayout({
      participants: [me, ana],
      view: { ...DEFAULT_STAGE_VIEW, pinnedIdentity: 'me' },
      lastSpeakerIdentity: null,
    });
    if (layout.kind !== 'speaker') throw new Error(layout.kind);
    expect(layout.main.identity).toBe('me');
    expect(ids(layout.strip)).toEqual(['ana']);
    expect(layout.floatingSelf).toBeNull();
  });

  it('gallery shows everyone in order', () => {
    const layout = computeStageLayout({ participants: [me, ana, budi], view: gallery, lastSpeakerIdentity: null });
    expect(layout.kind).toBe('gallery');
    if (layout.kind === 'gallery') expect(ids(layout.tiles)).toEqual(['me', 'ana', 'budi']);
  });

  it('hide self drops the local tile, but never when the user is alone', () => {
    const view = { ...gallery, hideSelf: true };
    const layout = computeStageLayout({ participants: [me, ana], view, lastSpeakerIdentity: null });
    if (layout.kind !== 'gallery') throw new Error(layout.kind);
    expect(ids(layout.tiles)).toEqual(['ana']);
    const alone = computeStageLayout({ participants: [me], view, lastSpeakerIdentity: null });
    if (alone.kind !== 'gallery') throw new Error(alone.kind);
    expect(ids(alone.tiles)).toEqual(['me']);
  });

  it('speaker view puts the active speaker in the main area and the rest in the strip', () => {
    const layout = computeStageLayout({
      participants: [me, ana, budi],
      view: speaker,
      lastSpeakerIdentity: 'budi',
    });
    if (layout.kind !== 'speaker') throw new Error(layout.kind);
    expect(layout.main.identity).toBe('budi');
    expect(ids(layout.strip)).toEqual(['me', 'ana']);
  });

  it('a short sound from someone else does not move the main tile', () => {
    const layout = computeStageLayout({
      participants: [{ ...me, isSpeaking: true }, { ...ana, isSpeaking: true }, budi],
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
    for (const mode of ['auto', 'speaker', 'gallery'] as const) {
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
      view: { ...gallery, pinnedIdentity: 'gone' },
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

describe('maxGridTiles', () => {
  it('picks the tile count from the space', () => {
    const wide = maxGridTiles(1280, 720);
    expect(wide).toBeGreaterThanOrEqual(25);
    expect(fitGrid(wide, 1280, 720).tileWidth).toBeGreaterThanOrEqual(160);
    expect(fitGrid(wide + 1, 1280, 720).tileWidth).toBeLessThan(160);
    const phone = maxGridTiles(390, 700);
    expect(fitGrid(phone, 390, 700).tileWidth).toBeGreaterThanOrEqual(160);
    expect(phone).toBeLessThan(wide);
  });

  it('is at least one and at most the cap', () => {
    expect(maxGridTiles(100, 50)).toBe(1);
    expect(maxGridTiles(0, 0)).toBe(MAX_GRID_TILES);
    expect(maxGridTiles(100000, 100000)).toBe(MAX_GRID_TILES);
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

describe('galleryPositions', () => {
  // A 2-column fit with 100 px tiles and an 8 px gap: the box is 208 px wide.
  const fit2 = { cols: 2, rows: 2, tileWidth: 100, tileHeight: 56.25 };

  it('centres a partial last row: 3 tiles in 2 columns put tile 3 in the middle', () => {
    const positions = galleryPositions(3, fit2, 8);
    expect(positions).toHaveLength(3);
    expect(positions[2].left).toBe((100 + 8) / 2);
    expect(positions[2].top).toBe(56.25 + 8);
  });

  it('leaves a full grid flush left: 4 tiles in 2 columns start every row at 0', () => {
    const positions = galleryPositions(4, fit2, 8);
    expect(positions.map((p) => p.left)).toEqual([0, 108, 0, 108]);
  });

  it('centres the second row of 5 tiles in 3 columns', () => {
    const fit3 = { cols: 3, rows: 2, tileWidth: 100, tileHeight: 56.25 };
    const positions = galleryPositions(5, fit3, 8);
    // Box width 316. Two tiles take 208 px, so the row starts at 54.
    expect(positions[3].left).toBe(54);
    expect(positions[4].left).toBe(54 + 108);
    expect(positions[3].top).toBe(56.25 + 8);
  });

  it('returns no positions for no tiles', () => {
    expect(galleryPositions(0, fit2, 8)).toEqual([]);
  });
});

describe('floatingSelfWidth', () => {
  it('is a quarter of the main tile', () => {
    expect(floatingSelfWidth(600)).toBe(150);
  });

  it('clamps to 72 px on a small main tile and 176 px on a large one', () => {
    expect(floatingSelfWidth(100)).toBe(72);
    expect(floatingSelfWidth(0)).toBe(72);
    expect(floatingSelfWidth(1200)).toBe(176);
  });
});
