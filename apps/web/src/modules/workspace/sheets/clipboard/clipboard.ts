import { readHtml } from './htmlIn';
import { toHtml } from './htmlOut';
import { readOwn, toOwn } from './own';
import { readTsv, toTsv } from './tsv';
import type { ClipCell, ClipTable } from './types';

export const OWN_TYPE = 'application/x-achilles-sheet+json';

export type ClipRead = { kind: 'table'; table: ClipTable } | { kind: 'nothing' };

/** A form too long to be read back is written empty, which a reader takes as not there. */
export function writeClipboard(data: DataTransfer, table: ClipTable): void {
  data.setData('text/plain', toTsv(table));
  data.setData('text/html', toHtml(table));
  data.setData(OWN_TYPE, toOwn(table));
}

function fromHtml(data: DataTransfer): ClipTable | null {
  const html = data.getData('text/html');
  const table = html ? readHtml(html) : null;
  // A picture in a layout table is still only a picture.
  return table && (table.cells.size || !table.dropped?.includes('images')) ? table : null;
}

function fromText(data: DataTransfer): ClipTable | null {
  const text = data.getData('text/plain');
  return text ? readTsv(text) : null;
}

/** Only the shown texts: no stored cells, styles, merges or source. */
function textsOnly({ rows, cols, cells, dropped }: ClipTable): ClipTable {
  const texts = new Map<string, ClipCell>();
  for (const [key, { text }] of cells) if (text !== '') texts.set(key, { text });
  return { rows, cols, cells: texts, merges: [], ...(dropped ? { dropped } : {}) };
}

/** The best of the three types that is there. `plain` is "paste values only". */
export function readClipboard(data: DataTransfer, { plain = false } = {}): ClipRead {
  const own = data.getData(OWN_TYPE);
  const table = (own ? readOwn(own) : null) ?? fromHtml(data) ?? fromText(data);
  if (!table) return { kind: 'nothing' };
  return { kind: 'table', table: plain ? textsOnly(table) : table };
}
