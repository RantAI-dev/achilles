/** What a shared screen of the rig shows: a page of text that stands still for 5 s, then another one. */
import { PATCH, STRIPE_PX } from './patch.ts';

const PAGE_MS = 5000;
/** Below the two rows of the strip. */
const TEXT_FROM = 0.2;
const LINE_PX = 34;
const FONT_PX = 22;
const MARGIN_PX = 40;
const LINE_LETTERS = 150;

/** Lines of made-up words, the same for the same page and different for the next one. */
function lines(page: number): () => string {
  let state = (page % 2_147_483_646) + 1;
  const next = (below: number) => (state = (state * 48_271) % 2_147_483_647) % below;
  return () => {
    let line = '';
    while (line.length < LINE_LETTERS) {
      line += `${Array.from({ length: 2 + next(8) }, () => String.fromCharCode(97 + next(26))).join('')} `;
    }
    return line.slice(0, LINE_LETTERS);
  };
}

/** Returns a painter that draws only when another page is due: nothing else of the picture changes. */
export function screenPage(pen: CanvasRenderingContext2D, width: number, height: number): (now: number) => void {
  let shown: number | null = null;
  return (now) => {
    const page = Math.floor(now / PAGE_MS);
    if (page === shown) return;
    shown = page;
    pen.fillStyle = '#ffffff';
    pen.fillRect(0, 0, width, height);
    pen.fillStyle = '#111111';
    pen.font = `${FONT_PX}px sans-serif`;
    const line = lines(page);
    for (let y = height * TEXT_FROM + LINE_PX; y < height - LINE_PX / 2; y += LINE_PX) {
      pen.fillText(line(), MARGIN_PX, y, width - 2 * MARGIN_PX);
    }
    const [left, top] = [Math.round(PATCH.left * width), Math.round(PATCH.top * height)];
    const [wide, high] = [Math.round(PATCH.width * width), Math.round(PATCH.height * height)];
    pen.fillStyle = '#ffffff';
    pen.fillRect(left, top, wide, high);
    pen.fillStyle = '#000000';
    for (let x = 0; x < wide; x += 2 * STRIPE_PX) pen.fillRect(left + x, top, STRIPE_PX, high);
  };
}
