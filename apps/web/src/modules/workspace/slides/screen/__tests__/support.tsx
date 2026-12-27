/* A `SlideEditor` on a real document session over the fake room, and what a person does with it. */
import { act, fireEvent, render, within } from '@testing-library/react';
import * as Y from 'yjs';
import type { DocOpenOptions } from '../../../../../lib/docSync/types';
import { Harness, joined } from '../../../../../lib/docSync/__tests__/support/harness';
import { createDeckModel } from '../../model/createDeckModel';
import type { DeckModel } from '../../model/deckModel';
import { SlideEditor } from '../SlideEditor';

/** A room whose deck holds what `fill` makes of the seed; without it, an empty document. */
export function room(fill?: (model: DeckModel) => void): Harness {
  const h = new Harness({ lines: [] });
  if (fill) change(h, fill);
  return h;
}

/** A change of the deck as the server holds it, told to nobody. */
export function change(h: Harness, edit: (model: DeckModel) => void): void {
  const model = createDeckModel(h.room.doc, { textOrigin: 'room' });
  edit(model);
  model.destroy();
}

/** The seed's slide `s1` and `count - 1` more after it. */
export const slidesOf = (count: number) => (model: DeckModel) => {
  let last = 's1';
  for (let i = 1; i < count; i++) {
    last = model.actions.addSlide(last, 'l6') as string;
    // Changes that are not saved yet may take only half of the room that is left.
    model.noteSynced();
  }
};

/** The deck as the server holds it, read on a copy so that reading leaves nothing behind. */
export function served<T>(h: Harness, read: (model: DeckModel) => T): T {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, h.room.snapshot());
  const model = createDeckModel(doc, { textOrigin: 'reader' });
  try {
    return read(model);
  } finally {
    model.destroy();
  }
}

/** Another person in the same room, who changes the deck without a screen. */
export async function other(h: Harness, userId = 'bea') {
  // The test window has no print dialog.
  window.print = () => {};
  const tab = h.tab(userId);
  const session = await act(() => joined(h, tab));
  const model = createDeckModel(session.getSnapshot().doc!, { textOrigin: 'other' });
  return {
    tab,
    session,
    model,
    async does(edit: (model: DeckModel) => void) {
      await act(async () => {
        edit(model);
        await h.settle();
      });
    },
  };
}

export const slideIds = (h: Harness) => served(h, (model) => model.slides().map((slide) => slide.id));
export const boxes = (h: Harness, page = slideIds(h)[0]) => served(h, (model) => model.page(page)!.elements.filter((box) => box.from === 'slide'));

export async function mount(h: Harness = room(), userId = 'ada', opening?: DocOpenOptions) {
  // The test window has no print dialog.
  window.print = () => {};
  const tab = h.tab(userId);
  // With `opening`, as the app opens a deck; without it the session offers no unsaved words.
  const session = opening
    ? await act(async () => {
        const opened = tab.sessions().open(userId, 'asset-1', 'Quarter review', opening);
        await h.settle();
        return opened.session;
      })
    : await act(() => joined(h, tab));
  const view = render(<SlideEditor session={session} me={{ id: userId, displayName: userId }} title="Quarter review" imageUrl={() => 'failed'} />);
  /** Delivers what is on the wire, and the frames the screen waits for. */
  const settle = async (ms = 40) => {
    await act(() => h.settle());
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    await act(() => h.settle());
  };
  await settle();
  const scope = within(view.container);
  const find = <T extends Element = HTMLElement>(selector: string) => view.container.querySelector<T>(selector) as T;
  const options = () => [...view.container.querySelectorAll<HTMLElement>('[role="option"]')];
  const open = () => options().findIndex((option) => option.getAttribute('aria-current') === 'true') + 1;
  const chosen = () => options().flatMap((option, at) => (option.getAttribute('aria-selected') === 'true' ? [at + 1] : []));
  const app = () => scope.getByRole('application');
  const box = (id: string) => find<HTMLButtonElement>(`button[data-id="${id}"]`);
  /** A press and release on the slide, at a point of its CSS pixels. */
  const click = (x: number, y: number, target: Element = app(), init: Record<string, unknown> = {}) => {
    const at = { clientX: x, clientY: y, pointerId: 1, button: 0, pointerType: 'mouse', ...init };
    fireEvent.pointerDown(target, at);
    fireEvent.pointerUp(target, at);
  };
  const key = (name: string, init: KeyboardEventInit = {}, target: Element = document.activeElement ?? view.container) =>
    fireEvent.keyDown(target, { key: name, ...init });
  return Object.assign(scope, { ...view, h, tab, session, settle, find, options, open, chosen, app, box, click, key });
}

/** happy-dom never says that anything came into view: here the first `near` slides of a strip do. */
export function viewOf(near: number): () => void {
  const real = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class {
    constructor(private readonly tell: IntersectionObserverCallback) {}
    observe(node: Element) {
      const list = node.closest('[role="listbox"]');
      const at = list ? [...list.querySelectorAll('[role="option"]')].indexOf(node.closest('[role="option"]')!) : 0;
      if (at >= 0 && at < near) this.tell([{ isIntersecting: true } as IntersectionObserverEntry], this as never);
    }
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
  return () => void (globalThis.IntersectionObserver = real);
}
