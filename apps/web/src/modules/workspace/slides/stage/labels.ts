import type { Page, SlideElement } from '../deck';

const KIND: Record<SlideElement['kind'], string> = {
  text: 'Text box',
  shape: 'Shape',
  line: 'Line',
  image: 'Picture',
  table: 'Table',
};

/** What a box is, without its name. */
export const kindName = (element: SlideElement): string => KIND[element.kind];

export function boxLabel(element: SlideElement): string {
  if (element.alt) return element.alt;
  const kind = KIND[element.kind];
  return element.name ? `${element.name}, ${kind.toLowerCase()}` : kind;
}

export function pageLabel(page: Page): string {
  const what = page.type === 'slide' ? `Slide ${page.number ?? ''}`.trim() : page.type === 'layout' ? 'Layout' : 'Master';
  return page.name ? `${what}, ${page.name}` : what;
}
