import type { Fill, Picture, SlideElement } from '../deck';

export type PictureSource = { url: string } | 'loading' | 'failed';
export type ImageUrl = (picture: Picture) => PictureSource;
/** Where a picture of the element being drawn can be loaded from. */
export type SourceOf = (picture: Picture | null) => PictureSource;

const inFill = (fill: Fill): Picture[] => (fill.type === 'image' && fill.image ? [fill.image] : []);

export function picturesOf(element: SlideElement): Picture[] {
  if (element.kind === 'image') return element.image ? [element.image] : [];
  if (element.kind === 'table') return [element.fill, ...element.cells.map((cell) => cell.fill)].flatMap(inFill);
  return element.kind === 'line' ? [] : inFill(element.fill);
}

/** By address, not by object, so a resolver that builds a new answer each time renders nothing again. */
export function sameSources(a: readonly PictureSource[], b: readonly PictureSource[]): boolean {
  const key = (source: PictureSource) => (typeof source === 'string' ? source : `url:${source.url}`);
  return a.length === b.length && a.every((source, i) => key(source) === key(b[i]));
}
