/** Where people are. What arrives is another client's, so every field of it is checked. */
import type { PeerAwareness } from '../../../../lib/docSync/types';
import { toneForSeed } from '../../../../lib/calendarTone';
import { areaOf, growToMerges } from '../grid/selection';
import { PEER_TONES } from '../grid/theme';
import type { GridPeer, GridSelection } from '../grid/types';
import type { SheetView } from '../model/types';

export interface PeerPlace {
  connId: string;
  userId: string;
  name: string;
  sheet: string;
  active: [row: string, col: string];
  area: [row: string, col: string, lastRow: string, lastCol: string];
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

const LONGEST_NAME = 80;

const ids = (value: unknown, length: number): value is string[] =>
  Array.isArray(value) && value.length === length && value.every((id) => typeof id === 'string' && ID.test(id));

/** Null for a state that says nothing usable. */
export function readPresence({ connId, userId, displayName, state }: PeerAwareness): PeerPlace | null {
  if (typeof connId !== 'string' || typeof userId !== 'string' || typeof displayName !== 'string') return null;
  if (typeof state !== 'object' || state === null) return null;
  const { v, sheet, active, area } = state;
  if (v !== 1 || typeof sheet !== 'string' || !ID.test(sheet) || !ids(active, 2) || !ids(area, 4)) return null;
  // By code points, so that no character is cut in half.
  const name = [...displayName.slice(0, LONGEST_NAME * 2)].slice(0, LONGEST_NAME).join('');
  return { connId, userId, name, sheet, active: active as PeerPlace['active'], area: area as PeerPlace['area'] };
}

/** This person's own state, or null while a part of it has no id. */
export function ownPresence(view: SheetView, { active, area }: GridSelection): Record<string, unknown> | null {
  const own = [view.rowAt(active.row), view.colAt(active.col)];
  const corners = [view.rowAt(area.top), view.colAt(area.left), view.rowAt(area.bottom), view.colAt(area.right)];
  if ([...own, ...corners].includes(undefined)) return null;
  return { v: 1, sheet: view.id, active: own, area: corners };
}

export const toneOf = (userId: string) => toneForSeed(userId);

/** The people on a sheet whose cells are still there. */
export function gridPeers(places: Iterable<PeerPlace>, view: SheetView): GridPeer[] {
  const peers: GridPeer[] = [];
  for (const { connId, userId, name, sheet, active, area } of places) {
    if (sheet !== view.id) continue;
    const [row, col] = [view.rowOf(active[0]), view.colOf(active[1])];
    const [top, left] = [view.rowOf(area[0]), view.colOf(area[1])];
    const [bottom, right] = [view.rowOf(area[2]), view.colOf(area[3])];
    if (row === null || col === null || top === null || left === null || bottom === null || right === null) continue;
    peers.push({
      id: connId,
      name,
      tone: PEER_TONES.indexOf(toneOf(userId)),
      active: { row, col },
      area: growToMerges(areaOf({ row: top, col: left }, { row: bottom, col: right }), view.merges),
    });
  }
  return peers;
}
