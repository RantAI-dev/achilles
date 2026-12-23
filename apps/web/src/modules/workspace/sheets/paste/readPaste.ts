/** What a paste event or the clipboard of the system holds, and where it comes from. */
import { readClipboard } from '../clipboard/clipboard';
import type { ClipTable } from '../clipboard/types';
import type { Origin } from './pastedCell';

/** What the HTML of Excel, Google Sheets and LibreOffice says about itself. */
const SPREADSHEET = /urn:schemas-microsoft-com:office:excel|data-sheets-|\bsd(?:val|num)=/;

export function readPaste(data: Pick<DataTransfer, 'getData'>): { table: ClipTable; origin: Origin } | null {
  const only = (hidden: (type: string) => boolean) =>
    readClipboard({ getData: (type: string) => (hidden(type) ? '' : data.getData(type)) } as DataTransfer);
  // In two calls, so that it is known whether plain text was all there was.
  const rich = only((type) => type === 'text/plain');
  if (rich.kind === 'table') {
    const html = () => (SPREADSHEET.test(data.getData('text/html')) ? 'sheet' : 'web');
    return { table: rich.table, origin: rich.table.source ? 'own' : html() };
  }
  const plain = only((type) => type !== 'text/plain');
  return plain.kind === 'table' ? { table: plain.table, origin: 'text' } : null;
}
