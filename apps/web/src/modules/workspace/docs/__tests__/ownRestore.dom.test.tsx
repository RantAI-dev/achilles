// A restore from the history panel over the open document: the session is told by the request, so the
// end of its socket is named as this person's, before the answer or after it.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as Y from 'yjs';
import { addParagraph } from '../../../../lib/docSync/__tests__/support/docs';
import { ALEX_ID, resetDemo } from '../../drive/__tests__/demoDriveHarness';
import { LAUNCH_ID, openScreen, TITLE, type Screen, type ScreenOptions } from './screenHarness';

const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

beforeEach(() => {
  document.head.appendChild(noMotion);
});
afterEach(() => {
  noMotion.remove();
  resetDemo();
});

const oldState = () => {
  const doc = new Y.Doc();
  addParagraph(doc, 'The dates we agreed');
  return Y.encodeStateAsUpdate(doc);
};

/** Holds the answer of the restore until the test lets it go. */
function heldAnswer() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const script: ScreenOptions['script'] = async (req, pass) => {
    const done = await pass();
    if (req.method === 'POST' && req.path.endsWith('/restore')) await gate;
    return done;
  };
  return { script, release: () => act(async () => release()) };
}

/** A live session of the plan, as the open screen holds one. */
async function live(doc: Screen) {
  const held = doc.sessions.open(ALEX_ID, LAUNCH_ID, TITLE);
  await doc.settle();
  expect(held.session.getSnapshot().phase).toBe('live');
  return held;
}

async function restoreFromPanel(oldScreen = false): Promise<void> {
  await userEvent.click(await screen.findByRole('button', { name: 'Version history' }));
  const panel = await screen.findByRole('dialog', { name: 'Version history' });
  await userEvent.click(await within(panel).findByRole('button', { name: /First outline/ }));
  await userEvent.click(await within(panel).findByRole('button', { name: 'Restore this version' }));
  // Only the old screen keeps a text of its own beside the saved document.
  expect(within(panel).queryByText(/prototype editor/) !== null).toBe(oldScreen);
  await userEvent.click(await within(panel).findByRole('button', { name: 'Restore this version' }));
}

describe('a restore from the history panel', () => {
  it('locks the document, and names the end of the socket as this person when it comes before the answer', async () => {
    const answer = heldAnswer();
    const doc = openScreen({ script: answer.script });
    const { session } = await live(doc);
    await restoreFromPanel();
    await waitFor(() => expect(session.getSnapshot().editable).toBe(false));

    act(() => doc.h.room.restore(oldState()));
    await doc.settle();
    expect(session.getSnapshot().notice).toBe(null);
    await answer.release();
    await waitFor(() => expect(session.getSnapshot().notice).toEqual({ kind: 'restored', by: 'me' }));
    await doc.settle();
    expect(session.getSnapshot().editable).toBe(true);
  }, 20000);

  it('names it the same when the answer comes first', async () => {
    const answer = heldAnswer();
    const doc = openScreen({ script: answer.script });
    const { session } = await live(doc);
    await restoreFromPanel();
    await waitFor(() => expect(session.getSnapshot().editable).toBe(false));

    await answer.release();
    await waitFor(() => expect(session.getSnapshot().editable).toBe(true));
    expect(session.getSnapshot().notice).toBe(null);
    act(() => doc.h.room.restore(oldState()));
    await doc.settle();
    await waitFor(() => expect(session.getSnapshot().notice).toEqual({ kind: 'restored', by: 'me' }));
  }, 20000);

  it('keeps the session until the answer when nothing else holds it', async () => {
    const answer = heldAnswer();
    const doc = openScreen({ script: answer.script });
    const held = await live(doc);
    await restoreFromPanel();
    await waitFor(() => expect(held.session.getSnapshot().editable).toBe(false));
    act(() => held.release());
    await doc.advance(1_000);
    expect(doc.h.room.live().length).toBe(1);
    await answer.release();
  }, 20000);

  it('asks for no sync client on the old screen', async () => {
    const doc = openScreen({ chosen: false });
    await restoreFromPanel(true);
    await screen.findByText(/^Restored\./);
    expect(doc.loads()).toBe(0);
  }, 20000);
});
