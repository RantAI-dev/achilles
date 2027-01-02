// A restore from the history panel over the open document: the session is told by the request, so the
// end of its socket is named as this person's, before the answer or after it.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { useState } from 'react';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as Y from 'yjs';
import { demoRuntime } from '../../../../api/demoRuntime';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { VersionHistoryPanel } from '../../../../components/version-history/VersionHistoryPanel';
import { addParagraph } from '../../../../lib/docSync/__tests__/support/docs';
import { ALEX_ID, PersonaSwitcher, resetDemo } from '../../drive/__tests__/demoDriveHarness';
import { useOwnRestore } from '../docSessions';
import DocVersionPreview from '../DocVersionPreview';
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
  // The restore is answered by the script, at the generation the list read: the demo door
  // refuses a document restore, and the session must not learn of it from the door.
  const script: ScreenOptions['script'] = async (req, pass) => {
    if (req.method === 'POST' && req.path.endsWith('/restore')) {
      await gate;
      return {
        generation: (req.body as { expectedGeneration: number }).expectedGeneration + 1,
        previousVersionId: null,
        version: null,
      };
    }
    return pass();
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

/** The launch plan as the door reads it, for the panel mounted beside the screen. */
async function launchAsset(): Promise<AssetResponse> {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const res = await demoRuntime!.fetch(`/v1/workspace/assets/${LAUNCH_ID}`);
  return (await res.json()) as AssetResponse;
}

/**
 * The history panel mounted directly, with the session wiring the screen's hook spreads into
 * it: the header entry is closed for a document, so the panel is opened here instead.
 */
function PanelHost({ asset, live }: { asset: AssetResponse; live: boolean }) {
  const ownRestore = useOwnRestore(asset, live);
  const [open, setOpen] = useState(false);
  return (
    <>
      <PersonaSwitcher />
      <button type="button" onClick={() => setOpen(true)}>
        Version history
      </button>
      <VersionHistoryPanel
        assetId={asset.id}
        title={asset.title}
        open={open}
        onOpenChange={setOpen}
        {...ownRestore}
        renderPreview={(state) => <DocVersionPreview assetId={asset.id} state={state} prototypeNote={!live} />}
      />
    </>
  );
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
    const doc = openScreen({ script: answer.script, mount: { extra: <PanelHost asset={await launchAsset()} live /> } });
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
    const doc = openScreen({ script: answer.script, mount: { extra: <PanelHost asset={await launchAsset()} live /> } });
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
    const doc = openScreen({ script: answer.script, mount: { extra: <PanelHost asset={await launchAsset()} live /> } });
    const held = await live(doc);
    await restoreFromPanel();
    await waitFor(() => expect(held.session.getSnapshot().editable).toBe(false));
    act(() => held.release());
    await doc.advance(1_000);
    expect(doc.h.room.live().length).toBe(1);
    await answer.release();
  }, 20000);

  it('asks for no sync client on the old screen', async () => {
    const answer = heldAnswer();
    const doc = openScreen({ chosen: false, script: answer.script, mount: { extra: <PanelHost asset={await launchAsset()} live={false} /> } });
    await answer.release();
    await restoreFromPanel(true);
    await screen.findByText(/^Restored\./);
    expect(doc.loads()).toBe(0);
  }, 20000);
});
