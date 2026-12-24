/* What the tools for the look of a deck work on. */
import type { Page, SlideElement } from '../../deck';
import type { Refused } from '../../model/actions';
import type { DeckModel } from '../../model/deckModel';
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

/** Runs a write of the deck, and says why it was refused. */
export function written(say: LooksGround['say'], result: unknown): boolean {
  if (!isRefused(result)) return true;
  say(REFUSALS[(result as Refused).refused]);
  return false;
}
