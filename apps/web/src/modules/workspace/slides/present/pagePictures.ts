import type { Page, Picture } from '../deck';
import { picturesOf } from '../stage/pictures';

/** Every picture a page draws, its background's first. */
export function pagePictures({ background, elements }: Page): Picture[] {
  const behind = background.type === 'image' && background.image ? [background.image] : [];
  return [...behind, ...elements.flatMap(picturesOf)];
}
