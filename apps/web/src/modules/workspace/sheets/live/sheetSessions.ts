// How every session of a sheet is opened. A session keeps the reader of whoever opened it first, so
// the screen and the history panel both take theirs from here. It loads yjs.
import type { PmNode } from '../../../../lib/docCodec';
import type { DocOpenOptions } from '../../../../lib/docSync/types';
import { blocksToText } from '../../docs/blocksToText';
import { sheetWorkReader } from '../screen/sheetWork';

/** By asset, what the last screen of it calls its sheets. */
const shown = new Map<string, () => ReadonlyMap<string, string> | undefined>();

/** The returned call takes the names back, unless a later screen has given its own. */
export function nameSheetsAs(assetId: string, names: () => ReadonlyMap<string, string> | undefined): () => void {
  shown.set(assetId, names);
  return () => void (shown.get(assetId) === names && shown.delete(assetId));
}

export const sheetOpenOptions = (assetId: string): DocOpenOptions => ({ touched: sheetWorkReader(() => shown.get(assetId)?.()) });

/** One line for each cell, as `readSheetWork` gave them. */
export const linesText = (blocks: readonly PmNode[] | undefined): string => blocksToText(blocks ?? []);
