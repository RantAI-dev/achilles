// What the rest of the Slides screen gets from the model.
import type * as Y from 'yjs';
import type { Page, Paragraph, ParagraphStyle, RunStyle } from '../deck';
import type { DeckActions, Refused } from './actions';
import type { Palette } from './color';
import type { Fonts } from './keyValues';
import type { LineValue } from './styleValues';

export interface SlideEntry { id: string; name: string | null; hidden: boolean; layout: string | null }
export interface LayoutEntry { id: string; name: string | null; master: string }
/** Where a body is. */
export type BodyPlace = { page: string; element: string; cell?: string } | { page: string; notes: true };
/** `pages`: the shown pages that may look different. */
export interface DeckChange { list: boolean; pages: ReadonlySet<string>; mine: boolean }

/** The two functions that turn attributes and marks into styles. The reader uses the same ones. */
export interface TextRules {
  paragraph(attrs: Readonly<Record<string, unknown>>): {
    style: ParagraphStyle; list: 'none' | 'bullet' | 'number'; bullet: string; numbering: string; start: number; base: RunStyle;
  };
  run(attrs: Readonly<Record<string, unknown>>, marks: Readonly<Record<string, unknown>>): RunStyle;
}

/** Undo and redo of this person's own steps. */
export interface DeckHistory {
  /** `false`: nothing left to do. `Refused`: it would pass a limit; the step stays for later. */
  undo(): boolean | Refused;
  redo(): boolean | Refused;
  /** May be true with nothing left of any step; `undo()` then returns false. */
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** Ends the current step, so that what follows is its own. */
  cut(): void;
  subscribe(run: () => void): () => void;
  /** For listening to its steps and holding one open: undo and redo go through the calls above, which take a whole action. */
  readonly manager: Y.UndoManager;
}

/** The theme a page takes from its master, with the colours as this page maps them. */
export interface PageTheme { master: string; name: string | null; palette: Palette; fonts: Fonts }

/** The reading half of the model. */
export interface DeckReading {
  readonly size: readonly [number, number];
  /** Live ones, in order. */
  slides(): readonly SlideEntry[];
  /** Live ones, by master, in order. */
  layouts(): readonly LayoutEntry[];
  /** A slide, layout or master; the same object until it changes. */
  page(id: string): Page | null;
  notes(slide: string): readonly Paragraph[];
  /** `null` for a page that is gone, or one without a master. */
  theme(page: string): PageTheme | null;
  /** `null` when its page, element, row or column is gone or deleted. */
  body(place: BodyPlace): Y.XmlFragment | null;
  textRules(place: BodyPlace): TextRules | null;
  /** The outline of an element as it is written: its own, or that of the counterpart it takes it from (R4). */
  outline(page: string, element: string): LineValue | null;
  subscribe(run: (change: DeckChange) => void): () => void;
  /** Final: no notice comes after it, and the reader is not to be asked again. */
  destroy(): void;
}

export interface DeckModel extends DeckReading {
  readonly actions: DeckActions;
  /** How many of the actions have written something: one that had nothing to do is not counted. */
  readonly writes: number;
  readonly history: DeckHistory;
  /** The screen calls it when nothing waits to be sent any more, and after the first sync. The room that is left under each limit is counted then. */
  noteSynced(): void;
}
