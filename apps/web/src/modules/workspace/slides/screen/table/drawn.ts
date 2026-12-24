// What the browser drew of a table. A row is at least its size and grows with its text, so only the
// drawn table knows where its rows end.
import type { TableBox } from '../../deck';
import { EMU_PER_PX } from '../../stage/units';

/** The last of that id: a slide shows the boxes of its layout first. */
const drawnTable = (slide: Element, id: string) => [...slide.querySelectorAll<HTMLElement>(`[data-box="${CSS.escape(id)}"] [role="table"]`)].at(-1);

/** In EMU; `undefined` where nothing is measured, and then the sizes of the rows hold. */
export function drawnHeights(slide: Element, table: TableBox): number[] | undefined {
  const node = drawnTable(slide, table.id);
  if (!node) return;
  // Computed, the tracks are lengths in the slide's own pixels, whatever the zoom.
  const tracks = getComputedStyle(node).gridTemplateRows.split(' ').map((track) => (track.endsWith('px') ? parseFloat(track) : NaN));
  if (tracks.length !== table.rows.length || !tracks.every((track) => track > 0)) return;
  return tracks.map((track) => Math.round(track * EMU_PER_PX));
}

export const drawnCell = (slide: Element, id: string, row: number, col: number) =>
  drawnTable(slide, id)?.querySelector(`:scope > [aria-rowindex="${row + 1}"] > [aria-colindex="${col + 1}"]`);
