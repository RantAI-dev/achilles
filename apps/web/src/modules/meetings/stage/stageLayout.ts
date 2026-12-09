// The stage layout for calls and meetings, as pure functions. happy-dom has no layout engine, so
// the sizes are computed here and tested without a DOM; the components only render the result.
import type { MediaParticipantState } from '../../../api/media/mediaSession';

export type StageMode = 'speaker' | 'gallery';

export interface StageViewState {
  mode: StageMode;
  /** The identity the user pinned to the main area, or null. */
  pinnedIdentity: string | null;
  /** Hide the local participant's own tile (never when they are alone). */
  hideSelf: boolean;
}

export const DEFAULT_STAGE_VIEW: StageViewState = { mode: 'gallery', pinnedIdentity: null, hideSelf: false };

export type StageLayout =
  | { kind: 'gallery'; tiles: MediaParticipantState[] }
  | { kind: 'speaker'; main: MediaParticipantState; strip: MediaParticipantState[] }
  /** `screen` is the sharer; `strip` holds everyone shown as a person, the sharer included. */
  | { kind: 'screen'; screen: MediaParticipantState; strip: MediaParticipantState[] }
  | { kind: 'empty' };

export interface StageLayoutInput {
  participants: MediaParticipantState[];
  view: StageViewState;
  /** The last remote identity that spoke, so the main tile does not flap between speakers. */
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

  if (view.mode === 'gallery' && !view.pinnedIdentity) return { kind: 'gallery', tiles: shown };
  if (view.mode === 'gallery' && !shown.some((p) => p.identity === view.pinnedIdentity)) {
    return { kind: 'gallery', tiles: shown };
  }
  if (shown.length === 1) return { kind: 'speaker', main: shown[0], strip: [] };

  const main =
    shown.find((p) => p.identity === view.pinnedIdentity) ??
    shown.find((p) => !p.isLocal && p.isSpeaking) ??
    shown.find((p) => p.identity === lastSpeakerIdentity) ??
    shown.find((p) => !p.isLocal) ??
    shown[0];
  return { kind: 'speaker', main, strip: shown.filter((p) => p.identity !== main.identity) };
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

/** The largest `aspect` rectangle inside `width` x `height`. */
export function fitRect(width: number, height: number, aspect: number): { width: number; height: number } {
  if (width <= 0 || height <= 0 || !(aspect > 0)) return { width: 0, height: 0 };
  const w = Math.min(width, height * aspect);
  return { width: w, height: w / aspect };
}

/** The filmstrip goes to the right of the main area on wide stages, else below it. */
export function stripPlacement(width: number, height: number): 'right' | 'bottom' {
  return height > 0 && width / height > 1.4 ? 'right' : 'bottom';
}

/** At most this many tiles render in the filmstrip; the rest collapse into one "+N" tile. */
export const STRIP_MAX_TILES = 25;
