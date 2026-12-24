// The deck on the Drive with comments: threads put there by the demo server, and what the screen shows.
import { act, createEvent, fireEvent, screen as page, within } from '@testing-library/react';
import * as Y from 'yjs';
import { demoRuntime } from '../../../../../api/demoRuntime';
import { ALEX_ID, JORDAN_ID, resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import type { Screen } from '../../../docs/__tests__/screenHarness';
import type { DeckModel } from '../../model/deckModel';
import { served, slidesOf } from '../../screen/__tests__/support';
import { DECK_ID, opened, root, settle, type SlideScreenOptions } from '../../live/__tests__/slideHarness';

export { ALEX_ID, DECK_ID, JORDAN_ID, resetDemo, root, served, settle };

export interface Commented extends Screen {
  /** Each request the app made, as `METHOD path`. */
  requests: string[];
  /** A box of the deck's first slide, one of its second, and the two slides. */
  ids: { first: string; second: string; box: string; far: string };
}

/** Words put into the first paragraph of a box. */
export function type(model: DeckModel, page: string, element: string, words: string): void {
  // The room's copy is changed by hand: the model writes text only through its editor.
  const body = model.body({ page, element })!.get(0) as unknown as { insert(at: number, content: unknown[]): void };
  body.insert(0, [new Y.XmlText(words)]);
}

export async function openCommented(options: SlideScreenOptions = {}): Promise<Commented> {
  const requests: string[] = [];
  const ids = { first: 's1', second: '', box: '', far: '' };
  const screen = await opened({
    fill: (model) => {
      slidesOf(2)(model);
      ids.second = model.slides()[1].id;
      ids.box = model.actions.addText('s1', [1_000_000, 1_000_000, 3_000_000, 1_000_000]) as string;
      ids.far = model.actions.addShape(ids.second, 'rect', [1_000_000, 1_000_000, 3_000_000, 1_000_000]) as string;
      type(model, 's1', ids.box, 'Numbers for the board');
    },
    script: (req, pass) => {
      requests.push(`${req.method} ${req.path}`);
      return pass();
    },
    ...options,
  });
  return Object.assign(screen, { requests, ids });
}

/** A call the demo server gets from somebody, past the app. */
export async function asPerson<T>(userId: string, path: string, method: string, body?: unknown): Promise<T> {
  const demo = demoRuntime!.fetch;
  demo.setActingUser(userId);
  const response = demo(`/v1/slides/${DECK_ID}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  demo.setActingUser(ALEX_ID);
  const answer = await response;
  if (!answer.ok) throw new Error(`${method} ${path} answered ${answer.status}: ${await answer.text()}`);
  return (answer.status === 204 ? undefined : await answer.json()) as T;
}

/** A thread that `userId` started on a slide or an object, and a hint of it to the client. */
export async function thread(doc: Screen, pageId: string, elementId: string | null, body: string, userId = JORDAN_ID): Promise<string> {
  const anchor = elementId === null ? { pageId } : { pageId, elementId };
  const made = await asPerson<{ id: string }>(userId, '/comment-threads', 'POST', { anchor, body });
  await hint(doc, made.id);
  return made.id;
}

export async function hint(doc: Screen, threadId: string, change: 'created' | 'updated' | 'deleted' = 'created') {
  act(() => doc.h.room.comment(threadId, change));
  // Hints that arrive close together are read once, a moment later.
  await settle(doc, 1100);
}

export const panel = () => document.querySelector<HTMLElement>('section[aria-label="Comments"]');
export const cards = () => [...(panel()?.querySelectorAll<HTMLElement>('article') ?? [])];
/** The first comment of each thread in the panel, in the order shown. */
export const listed = () => cards().map((card) => card.querySelector('[data-comment-body]')?.textContent);

export interface Stored {
  id: string;
  anchor: { pageId: string; elementId?: string | null };
  quotedText?: string | null;
  isResolved: boolean;
  replyCount: number;
  rootComment: { body: string };
}

/** The threads of the deck as the server holds them. */
export const stored = async () => (await asPerson<{ data: Stored[] }>(ALEX_ID, '/comment-threads?status=all', 'GET')).data;

export const stage = () => root()!.querySelector<HTMLElement>('[data-page]')!;
export const composer = () => page.queryByRole('dialog', { name: 'New comment' });
export const field = () => composer()!.querySelector<HTMLTextAreaElement>('textarea')!;

/** A press on the slide at a point of its CSS pixels; `from` is what is under the pointer. */
export function press(x: number, y: number, from: Element = stage()) {
  const at = { clientX: x, clientY: y, button: 0, detail: 1, pointerId: 1, pointerType: 'mouse' };
  act(() => {
    fireEvent.pointerDown(from, at);
    fireEvent.pointerUp(from, at);
    fireEvent.click(from, at);
  });
}

/** Inside the box of the first slide, and beside it. */
export const ON_BOX = [200, 150] as const;
export const BESIDE_BOX = [900, 600] as const;

export function shortcut(target: Element = root()!.querySelector('[role="listbox"]')!, { altGraph = false } = {}) {
  const event = createEvent.keyDown(target, { key: 'm', code: 'KeyM', ctrlKey: true, altKey: true });
  // happy-dom answers `AltGraph` with the Alt key, which no browser does.
  Object.defineProperty(event, 'getModifierState', { value: (name: string) => name === 'AltGraph' && altGraph });
  act(() => void fireEvent(target, event));
}

export async function send(doc: Screen, words: string) {
  act(() => void fireEvent.change(field(), { target: { value: words } }));
  await act(async () => void fireEvent.click(within(composer()!).getByRole('button', { name: 'Comment' })));
  await settle(doc);
}
