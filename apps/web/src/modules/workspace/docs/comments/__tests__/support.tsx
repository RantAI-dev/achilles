// The Docs screen on the demo door with the comments part, and threads put there by the server's side.
import { act, screen as page, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { demoRuntime } from '../../../../../api/demoRuntime';
import type { TransportRequest } from '../../../../../api/http';
import { ALEX_ID, JORDAN_ID, resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { openScreen, LAUNCH_ID, type Screen, type ScreenOptions } from '../../__tests__/screenHarness';
import { DOC_PARTS } from '../../docParts';
import type { DocPart } from '../../editor/parts';
import { anchorSelection } from '../anchors';
import { commentsPart } from '../commentsPart';

export { ALEX_ID, JORDAN_ID, LAUNCH_ID };

const parts = DOC_PARTS as DocPart[];
let kept: DocPart[] = [];

/** Only this part, whatever an earlier test file left in the list. */
export function withCommentsPart(): void {
  kept = parts.splice(0, parts.length, commentsPart);
}

export function cleanUp(): void {
  parts.splice(0, parts.length, ...kept);
  resetDemo();
}

export interface CommentScreen extends Screen {
  /** Each request the app made, as `METHOD path`. */
  requests: string[];
  keys: (string | undefined)[];
}

export const textbox = () => document.querySelector<HTMLElement>('[data-doc-screen] .ProseMirror')!;
export const editor = () => (textbox() as unknown as { editor: Editor }).editor;

export async function openCommented(
  options: ScreenOptions & { answer?: (req: TransportRequest, pass: () => Promise<unknown>) => Promise<unknown> } = {},
): Promise<CommentScreen> {
  const requests: string[] = [];
  const keys: (string | undefined)[] = [];
  const screen = openScreen({
    lines: ['Launch is in November', 'Venue is booked'],
    ...options,
    script: (req, pass) => {
      requests.push(`${req.method} ${req.path}`);
      if (req.method === 'POST') keys.push(req.headers?.['Idempotency-Key']);
      return options.answer ? options.answer(req, pass) : pass();
    },
  });
  await page.findByRole('button', { name: 'Editor options' });
  await waitFor(() => {
    if (screen.loads() === 0) throw new Error('the sync client was not asked for');
  });
  await screen.settle();
  return { ...screen, requests, keys };
}

/** A call the demo server gets from somebody, past the app. */
export async function asPerson<T>(userId: string, path: string, method: string, body?: unknown): Promise<T> {
  const demo = demoRuntime!.fetch;
  demo.setActingUser(userId);
  const response = demo(`/v1/docs/${LAUNCH_ID}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  demo.setActingUser(ALEX_ID);
  const answer = await response;
  if (!answer.ok) throw new Error(`${method} ${path} answered ${answer.status}: ${await answer.text()}`);
  return (answer.status === 204 ? undefined : await answer.json()) as T;
}

export function positionOf(words: string): number {
  let found = -1;
  editor().state.doc.descendants((node, pos) => {
    const index = node.isText ? node.text!.indexOf(words) : -1;
    if (found < 0 && index >= 0) found = pos + index;
  });
  if (found < 0) throw new Error(`no "${words}" in the document`);
  return found;
}

export function selectWords(words: string): void {
  act(() => void editor().commands.setTextSelection({ from: positionOf(words), to: positionOf(words) + words.length }));
}

export function anchorOf(words: string, generation = 1) {
  selectWords(words);
  const draft = anchorSelection(editor().state, generation)!;
  act(() => void editor().commands.setTextSelection(1));
  return draft;
}

/** A thread on `words` that `userId` started. */
export async function thread(words: string, body: string, userId = JORDAN_ID): Promise<string> {
  const made = await asPerson<{ id: string }>(userId, '/comment-threads', 'POST', { ...anchorOf(words), body });
  return made.id;
}

/** The room's hint about a thread, delivered to the client. */
export async function hint(doc: Screen, threadId: string, change: 'created' | 'updated' | 'deleted' = 'created') {
  act(() => doc.h.room.comment(threadId, change));
  await doc.settle();
}

export const marked = () =>
  [...textbox().querySelectorAll<HTMLElement>('[data-comment-thread]')].map((node) => node.textContent);

export const panel = () => document.querySelector<HTMLElement>('section[aria-label="Comments"]');

/** The body of each thread in the panel, in the order shown. */
export const listed = () =>
  [...(panel()?.querySelectorAll('article') ?? [])].map(
    (article) => article.querySelector('[data-comment-body]')?.textContent,
  );
