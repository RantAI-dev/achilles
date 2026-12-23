// What an action hands to the model. An action resolves its targets to ids when it is called;
// `plan` then checks the document as it is when its turn comes.
import type { BookMirror } from '../bookMirror';
import type { Step } from '../plan';
import type { Refusal, SheetViews } from '../types';

export interface Context {
  book: BookMirror;
  views: SheetViews;
}

export type Planned =
  | {
      steps: Step[];
      sheet?: string;
      /** Asked after each pause: why nothing more of the action may be written. */
      halt?(): Refusal | null;
    }
  | { refused: Refusal };

export type Prepared = { plan(): Planned } | { refused: Refusal };

export const refused = (refused: Refusal): { refused: Refusal } => ({ refused });

/** A whole number from 1 to `count`. */
export const within = (value: number, count: number): boolean => Number.isInteger(value) && value >= 1 && value <= count;
