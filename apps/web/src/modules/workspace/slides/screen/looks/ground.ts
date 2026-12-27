/* What the tools for the look of a deck work on. */
import type { Page, SlideElement } from '../../deck';
import { resolveColor } from '../../model/color';
import type { DeckModel } from '../../model/deckModel';
import type { ColorValue } from '../../model/styleValues';
import { cssColor } from '../../stage/css';
import { isRefused, REFUSALS } from '../messages';

export interface LooksGround {
  model: DeckModel;
  page: Page | null;
  /** The chosen boxes of the open slide. */
  selection: readonly string[];
  /** The chosen slides of the film strip. */
  slides: readonly string[];
  say: (words: string) => void;
  announce: (words: string) => void;
  /** Read at the moment of writing: a menu may still be up when the right has gone. */
  may: () => boolean;
}

export const chosenOf = ({ page, selection }: Pick<LooksGround, 'page' | 'selection'>): readonly SlideElement[] =>
  page?.elements.filter((element) => element.from === page.type && selection.includes(element.id)) ?? [];

/** What the chosen ones share, or `mixed`. */
export function common<T>(values: readonly T[]): { value: T | null; mixed: boolean } {
  const mixed = new Set(values).size > 1;
  return { value: mixed ? null : (values[0] ?? null), mixed };
}

/** A colour of the document as this page draws it. */
export function cssOn({ model, page }: Pick<LooksGround, 'model' | 'page'>): (value: ColorValue) => string {
  const palette = (page && model.theme(page.id))?.palette;
  return (value) => (palette ? cssColor(resolveColor(value, palette)) : 'transparent');
}

/** Runs a write of the deck: says why it was refused, or else `done`, or that nothing changed. */
export function written({ model, say, announce }: LooksGround, write: () => unknown, done?: string): void {
  const before = model.writes;
  const result = write();
  if (isRefused(result)) say(REFUSALS[result.refused]);
  else if (done) announce(model.writes === before ? 'No change' : done);
}
