// What the screen asks of the model. A refusal is said; what was made is chosen.
import type { Frame, Page } from '../deck';
import type { Flip, Limited, Refused } from '../model/actions';
import type { DeckModel } from '../model/deckModel';
import type { EditCommand } from '../edit/keys';
import type { Placements } from '../edit/transform';
import { arranging } from './looks/arranging';
import type { LooksGround } from './looks/ground';
import { isRefused, REFUSALS } from './messages';
import { moveTarget, type Strip } from './strip';
import type { Tool } from './insert';

export interface Ground {
  model: DeckModel;
  strip: Strip;
  page: Page | null;
  selection: readonly string[];
  select: (ids: readonly string[]) => void;
  /** Chooses these slides and opens the first. */
  choose: (ids: readonly string[]) => void;
  /** The line that is seen, for a refusal. */
  say: (words: string) => void;
  /** Said to a screen reader only. */
  announce: (words: string) => void;
  replay: (way: 'undo' | 'redo') => void;
  looks: LooksGround;
}

/** How far a copy of boxes lands from them, in EMU. */
const OFFSET = 190_500;

export function createCommands(ground: Ground) {
  const { model, strip, page, selection, select, choose, say, announce } = ground;
  const { actions } = model;

  /** The result, or `undefined` once the refusal is said. */
  function done<T>(result: T | Refused): T | undefined {
    if (!isRefused(result)) return result;
    say(REFUSALS[result.refused as Limited]);
  }

  return {
    addSlide(layout?: string) {
      const id = done(actions.addSlide(strip.open, layout));
      if (id) choose([id]);
    },
    copySlides() {
      const ids = done(actions.duplicateSlides(strip.chosen));
      if (ids?.length) choose(ids);
    },
    deleteSlides: () => void done(actions.deleteSlides(strip.chosen)),
    moveSlides(by: -1 | 1) {
      const before = moveTarget(strip.order, strip.chosen, by);
      if (before !== undefined) done(actions.moveSlides(strip.chosen, before));
    },
    moveSlidesBefore: (before: string | null) => void done(actions.moveSlides(strip.chosen, before)),
    hideSlides(on: boolean) {
      done(actions.setHidden(strip.chosen, on));
    },
    /** A new box of `tool`; `null` when nothing was made. */
    insert(tool: Tool, frame: Frame, flip: Flip): string | null {
      if (!page) return null;
      const made =
        tool.kind === 'text'
          ? actions.addText(page.id, frame)
          : tool.kind === 'shape'
            ? actions.addShape(page.id, tool.geom, frame)
            : actions.addLine(page.id, tool.geom, frame, flip);
      const id = done(made) ?? null;
      if (id) {
        select([id]);
        announce(`${tool.kind === 'text' ? 'Text box' : tool.kind === 'shape' ? 'Shape' : 'Line'} added`);
      }
      return id;
    },
    place(places: Placements, { copy }: { copy: boolean }) {
      if (!page) return;
      if (!copy) return void done(actions.place(page.id, new Map(Object.entries(places))));
      // A copy drag only moves: one distance holds for all.
      const [id, to] = Object.entries(places)[0] ?? [];
      const from = page.elements.find((element) => element.id === id && element.from === page.type);
      if (!from) return;
      const ids = done(actions.duplicate(page.id, Object.keys(places), [to.frame[0] - from.frame[0], to.frame[1] - from.frame[1]]));
      if (ids?.length) select(ids);
    },
    box(command: EditCommand) {
      if (command === 'undo' || command === 'redo') return ground.replay(command);
      if (!page || selection.length === 0) return;
      if (command === 'duplicate') {
        const ids = done(actions.duplicate(page.id, selection, [OFFSET, OFFSET]));
        if (ids?.length) select(ids);
      } else if (command === 'remove') {
        done(actions.remove(page.id, selection));
        announce(selection.length === 1 ? 'Object removed' : `${selection.length} objects removed`);
      } else if (command === 'group' || command === 'ungroup') arranging(ground.looks)[command]();
      else if (command !== 'selectAll') arranging(ground.looks).order(command);
    },
  };
}

export type Commands = ReturnType<typeof createCommands>;
