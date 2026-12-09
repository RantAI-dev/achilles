// The stage layout for calls and meetings, as pure functions. happy-dom has no layout engine, so
// the sizes are computed here and tested without a DOM; the components only render the result.
import type { MediaParticipantState } from '../../../api/media/mediaSession';

/**
 * `auto` (Google Meet): a screen share takes the main area; two people show the other person large
 * with a floating self view; three or more show the gallery. `speaker` and `gallery` are fixed.
 */
export type StageMode = 'auto' | 'speaker' | 'gallery';

export interface StageViewState {
  mode: StageMode;
  /** The identity the user pinned to the main area, or null. */
  pinnedIdentity: string | null;
  /** Hide the local participant's own tile (never when they are alone). */
  hideSelf: boolean;
}

export const DEFAULT_STAGE_VIEW: StageViewState = { mode: 'auto', pinnedIdentity: null, hideSelf: false };

export type StageLayout =
  | { kind: 'gallery'; tiles: MediaParticipantState[] }
  /**
   * `floatingSelf` is the local user drawn as a small picture over the main area instead of in the
   * strip: set for two people in `auto` or `speaker` mode when the main person is the other one.
   */
  | {
      kind: 'speaker';
      main: MediaParticipantState;
      strip: MediaParticipantState[];
      floatingSelf: MediaParticipantState | null;
    }
  /** `screen` is the sharer; `strip` holds everyone shown as a person, the sharer included. */
  | { kind: 'screen'; screen: MediaParticipantState; strip: MediaParticipantState[] }
  | { kind: 'empty' };

export interface StageLayoutInput {
  participants: MediaParticipantState[];
  view: StageViewState;
  /**
   * The remote identity that last spoke long enough to take the main area (useActiveSpeaker
   * debounces it), so the main tile does not flap on a short sound from someone else.
   */
  lastSpeakerIdentity: string | null;
}

/** Who the stage shows, and where. */
export function computeStageLayout({ participants, view, lastSpeakerIdentity }: StageLayoutInput): StageLayout {
  if (participants.length === 0) return { kind: 'empty' };
  const shown =
    view.hideSelf && participants.length > 1 ? participants.filter((p) => !p.isLocal) : participants;

  // A pinned sharer wins; otherwise a remote sharer before the local one.
  const sharers = participants.filter((p) => p.screenSharing);
  if (sharers.length > 0) {
    const screen =
      sharers.find((p) => p.identity === view.pinnedIdentity) ??
      sharers.find((p) => !p.isLocal) ??
      sharers[0];
    return { kind: 'screen', screen, strip: shown };
  }

  const pinnedShown = view.pinnedIdentity !== null && shown.some((p) => p.identity === view.pinnedIdentity);
  const gallery = view.mode === 'gallery' || (view.mode === 'auto' && participants.length >= 3);
  if (gallery && !pinnedShown) return { kind: 'gallery', tiles: shown };
  if (shown.length === 1) return { kind: 'speaker', main: shown[0], strip: [], floatingSelf: null };

  const main =
    shown.find((p) => p.identity === view.pinnedIdentity) ??
    shown.find((p) => p.identity === lastSpeakerIdentity) ??
    shown.find((p) => !p.isLocal) ??
    shown[0];
  const strip = shown.filter((p) => p.identity !== main.identity);
  if (shown.length === 2 && !main.isLocal && strip[0]?.isLocal) {
    return { kind: 'speaker', main, strip: [], floatingSelf: strip[0] };
  }
  return { kind: 'speaker', main, strip, floatingSelf: null };
}

export interface GridFit {
  cols: number;
  rows: number;
  tileWidth: number;
  tileHeight: number;
}

/**
 * The even grid with the largest tiles of ratio `aspect` that fits `count` tiles in `width` x
 * `height` with `gap` pixels between tiles. Ties keep fewer columns.
 */
export function fitGrid(count: number, width: number, height: number, aspect = 16 / 9, gap = 8): GridFit {
  if (count <= 0) return { cols: 0, rows: 0, tileWidth: 0, tileHeight: 0 };
  if (width <= 0 || height <= 0) {
    const cols = Math.ceil(Math.sqrt(count));
    return { cols, rows: Math.ceil(count / cols), tileWidth: 0, tileHeight: 0 };
  }
  let best: GridFit = { cols: 1, rows: count, tileWidth: 0, tileHeight: 0 };
  for (let cols = 1; cols <= count; cols += 1) {
    const rows = Math.ceil(count / cols);
    const cellW = (width - gap * (cols - 1)) / cols;
    const cellH = (height - gap * (rows - 1)) / rows;
    if (cellW <= 0 || cellH <= 0) continue;
    const tileWidth = Math.min(cellW, cellH * aspect);
    if (tileWidth > best.tileWidth) {
      best = { cols, rows, tileWidth, tileHeight: tileWidth / aspect };
    }
  }
  return best;
}

/**
 * Where each gallery tile sits in a box `fit.cols` tiles wide. Rows fill left to right, and each row
 * is centred in the box, so a partial last row sits in the middle (Zoom, Google Meet).
 */
export function galleryPositions(count: number, fit: GridFit, gap: number): { left: number; top: number }[] {
  const boxWidth = fit.cols * fit.tileWidth + gap * (fit.cols - 1);
  const positions: { left: number; top: number }[] = [];
  for (let i = 0; i < count; i += 1) {
    const row = Math.floor(i / fit.cols);
    const rowStart = row * fit.cols;
    const inRow = Math.min(fit.cols, count - rowStart);
    const rowWidth = inRow * fit.tileWidth + gap * (inRow - 1);
    const col = i - rowStart;
    positions.push({
      left: (boxWidth - rowWidth) / 2 + col * (fit.tileWidth + gap),
      top: row * (fit.tileHeight + gap),
    });
  }
  return positions;
}

/**
 * How many grid tiles the space holds before the rest fold into one "+N" tile (Google Meet picks the
 * tile count from the space): the largest count whose tiles stay at least `minTileWidth` wide, at
 * least 1, at most `MAX_GRID_TILES`.
 */
export function maxGridTiles(width: number, height: number, minTileWidth = 160, gap = 8): number {
  if (width <= 0 || height <= 0) return MAX_GRID_TILES;
  let best = 1;
  for (let n = 1; n <= MAX_GRID_TILES; n += 1) {
    if (fitGrid(n, width, height, 16 / 9, gap).tileWidth >= minTileWidth) best = n;
  }
  return best;
}

export const MAX_GRID_TILES = 49;

/** The largest `aspect` rectangle inside `width` x `height`. */
export function fitRect(width: number, height: number, aspect: number): { width: number; height: number } {
  if (width <= 0 || height <= 0 || !(aspect > 0)) return { width: 0, height: 0 };
  const w = Math.min(width, height * aspect);
  return { width: w, height: w / aspect };
}

/** The floating self view is a quarter of the main tile, between 72 and 176 px wide. */
export function floatingSelfWidth(mainWidth: number): number {
  return Math.min(176, Math.max(72, Math.round(mainWidth * 0.25)));
}

/** The filmstrip goes to the right of the main area on wide stages, else below it. */
export function stripPlacement(width: number, height: number): 'right' | 'bottom' {
  return height > 0 && width / height > 1.4 ? 'right' : 'bottom';
}

/** At most this many tiles render in the filmstrip; the rest collapse into one "+N" tile. */
export const STRIP_MAX_TILES = 25;
