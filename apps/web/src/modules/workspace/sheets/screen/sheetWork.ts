/**
 * Unsaved work of a sheet as text to give back to the person who wrote it. It reads only the
 * document, which may be one the server never took.
 */
import * as Y from 'yjs';
import type { TouchedReader } from '../../../../lib/docSync/types';
import { SheetMirror } from '../model/sheetMirror';
import { touchedCells } from '../model/touchedCells';
import { a1Formula } from './a1Formula';

const CELLS = 10_000;

const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });

/** `shownNames` answers when the work is read, with what the screen then calls its sheets. */
export const sheetWorkReader = (shownNames?: () => ReadonlyMap<string, string> | undefined): TouchedReader => (doc, updates) => {
  try {
    const touched = touchedCells(doc, updates, CELLS);
    if (touched.length === 0) return [];
    const sheets = doc.getMap<Y.Map<unknown>>('sheets');
    const mirrors = new Map<string, SheetMirror | null>();
    const sheetOf = (id: string) => {
      let mirror = mirrors.get(id);
      if (mirror !== undefined) return mirror;
      const map = sheets.get(id);
      mirror = map instanceof Y.Map ? new SheetMirror(id, map, () => {}) : null;
      mirrors.set(id, mirror);
      return mirror;
    };
    const names = shownNames?.();
    return touched.map(({ sheet, cell, text }) => {
      const name = names?.get(sheet) ?? sheets.get(sheet)?.get('name');
      let shown = text.startsWith("'") ? text.slice(1) : text;
      if (text.startsWith('=')) {
        try {
          shown = a1Formula(text, sheet, sheetOf, names);
        } catch {
          // The stored form still says more than nothing.
        }
      }
      return paragraph(`${typeof name === 'string' ? name : 'Sheet'}!${cell}: ${shown}`);
    });
  } catch {
    return [paragraph('Some changes could not be read')];
  }
};

export const readSheetWork = sheetWorkReader();
