// What the text editor needs of the deck's model, and nothing more.
import type { StepCapture } from '../../docs/editor/composedStep';
import type { Frame } from '../deck';
import type { BodyPlace, DeckReading } from '../model/deckModel';

export interface TextHistory {
  undo(): unknown;
  redo(): unknown;
  /** Ends the current step, so that what follows is its own. */
  cut(): void;
  /** Holds a step open while a text is composed. */
  readonly manager: StepCapture;
}

/** Where a box is put: all three go together (W7). */
export interface Placed { frame: Frame; rot: number; flip: 'h' | 'v' | 'hv' | null }

export interface TextModel extends Pick<DeckReading, 'page' | 'body' | 'textRules' | 'subscribe'> {
  readonly history: TextHistory;
  readonly actions: {
    place(page: string, changes: ReadonlyMap<string, Placed>): unknown;
    format(page: string, ids: readonly string[], change: { fit: readonly [fontScale: number, spaceCut: number] }): unknown;
  };
}

/** One string for a place, for a key or a dependency. */
export const placeKey = (place: BodyPlace): string => JSON.stringify('notes' in place ? [place.page] : [place.page, place.element, place.cell ?? null]);
export const samePlace = (a: BodyPlace, b: BodyPlace): boolean => placeKey(a) === placeKey(b);
