/* The styles of a print, which are in the page only while one is under way. */
import type { Page } from '../deck';
import { round } from '../stage/units';

const EMU_PER_INCH = 914400;

export const sheetSize = ([width, height]: Page['size']) => ({ width: `${round(width / EMU_PER_INCH)}in`, height: `${round(height / EMU_PER_INCH)}in` });

export function printStyle(size: Page['size']): string {
  const { width, height } = sheetSize(size);
  return `
@page { size: ${width} ${height}; margin: 0 }
[data-print-list] { position: absolute; top: 0; left: -100000px }
@media print {
  :root { color-scheme: light !important }
  html, body { display: block !important; position: static !important; width: auto !important; height: auto !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important; overflow: visible !important; background: none !important }
  body > :not([data-print-list]) { display: none !important }
  [data-print-list] { position: static }
  [data-print-page], [data-print-page] * { -webkit-print-color-adjust: exact; print-color-adjust: exact }
  [data-print-page] + [data-print-page] { break-before: page }
}
`;
}
