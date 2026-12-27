// The page while one of its texts is edited, and where that text is.
import type { Page, Paragraph, PlaceholderRole, ShapeBox, SlideElement, TableBox } from '../deck';
import type { BodyPlace } from '../model/deckModel';
import { boxLabel } from '../stage/labels';
import { shapePath } from '../stage/shapes/shapePath';
import { EMU_PER_PX, px } from '../stage/units';
import { placeKey } from './textModel';

export function elementAt(page: Page, place: BodyPlace): SlideElement | null {
  if ('notes' in place) return null;
  return page.elements.find(({ id, from }) => id === place.element && from === page.type) ?? null;
}

/** Straight and not mirrored: so its text is edited, around the same middle. */
export const straight = <E extends ShapeBox | TableBox>(element: E): E =>
  element.rot || element.flipH || element.flipV ? { ...element, rot: 0, flipH: false, flipV: false } : element;

const clear = (paragraph: Paragraph): Paragraph => {
  const base = { ...paragraph.base, color: { ...paragraph.base.color, alpha: 0 } };
  return {
    ...paragraph,
    base,
    runs: paragraph.runs.map((run) => (run.type === 'break' ? run : { ...run, link: null, style: { ...run.style, color: base.color, underline: false, strike: false } })),
  };
};

function withoutText(element: ShapeBox | TableBox, cell: string | undefined): SlideElement {
  if (element.kind !== 'table') {
    const { text } = element;
    // Not `empty`, or an empty placeholder would show its prompt under the caret.
    return { ...straight(element), text: { ...text, empty: false, paragraphs: [{ ...text.paragraphs[0], sign: null, runs: [] }] } };
  }
  return {
    ...straight(element),
    cells: element.cells.map((at) =>
      at.bodies.some(({ key }) => key === cell)
        // The words stay, unseen: they hold the row open.
        ? { ...at, bodies: at.bodies.map((body) => ({ ...body, paragraphs: body.paragraphs.map(clear) })) }
        : at,
    ),
  };
}

const made = new WeakMap<Page, { key: string; page: Page }>();

/** The page to draw, and to point at, while the text at `place` is open: its box is straight and its text left out. */
export function pageForEditing(page: Page, place: BodyPlace): Page {
  const element = elementAt(page, place);
  if ('notes' in place || !element || element.kind === 'line' || element.kind === 'image') return page;
  const key = placeKey(place);
  const known = made.get(page);
  if (known?.key === key) return known.page;
  const edited = withoutText(element, place.cell);
  const next = { ...page, elements: page.elements.map((one) => (one === element ? edited : one)) };
  made.set(page, { key, page: next });
  return next;
}

const ROLES: Record<PlaceholderRole, string> = {
  title: 'Title', centerTitle: 'Title', subtitle: 'Subtitle', body: 'Text', object: 'Content', picture: 'Picture',
  date: 'Date', footer: 'Footer', number: 'Slide number',
};

/** What the open text is called. */
export function textLabel(page: Page, place: BodyPlace): string {
  if ('notes' in place) return 'Speaker notes';
  const element = elementAt(page, place);
  if (!element) return 'Text';
  if (element.kind === 'table') {
    const cell = element.cells.find(({ bodies }) => bodies.some(({ key }) => key === place.cell));
    return cell ? `${boxLabel(element)}, row ${cell.row + 1}, column ${cell.col + 1}` : boxLabel(element);
  }
  return element.name ?? (element.placeholder ? ROLES[element.placeholder] : boxLabel(element));
}

export type Point = readonly [x: number, y: number];

/** A point on the box as it is drawn, over the same words of the box as it is edited. Both in EMU of the page. */
export function onStraight([x, y]: Point, element: SlideElement): Point {
  const { frame, rot, flipH, flipV } = element;
  const [cx, cy] = [frame[0] + frame[2] / 2, frame[1] + frame[3] / 2];
  const angle = (-rot / 60_000) * (Math.PI / 180);
  const [dx, dy] = [x - cx, y - cy];
  const across = dx * Math.cos(angle) - dy * Math.sin(angle);
  const down = dx * Math.sin(angle) + dy * Math.cos(angle);
  if (!('text' in element) || (!flipH && !flipV)) return [cx + across, cy + down];
  // A mirror moves the text to the other side as it is; upside down also turns it by half.
  const [left, top, w, h] = shapePath(element.geom, px(frame[2]), px(frame[3]), element.adjust).text.map((value) => value * EMU_PER_PX);
  const [offX, offY] = [left + w / 2 - frame[2] / 2, top + h / 2 - frame[3] / 2];
  const turn = flipV ? -1 : 1;
  return [cx + offX + turn * (across - (flipH ? -offX : offX)), cy + offY + turn * (down - (flipV ? -offY : offY))];
}
