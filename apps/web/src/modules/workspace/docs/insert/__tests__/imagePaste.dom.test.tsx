// Copying a picture and pasting it: at once in the same document, registered first from another.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import * as Y from 'yjs';
import type { TransportRequest } from '../../../../../api/http';
import { addParagraph, pmLines } from '../../../../../lib/docSync/__tests__/support/docs';
import { ALEX_ID, resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import type { Script } from '../../__tests__/screenHarness';
import { PASTE_NOT_ADDED, PICTURE_NOT_COPIED } from '../pasteInput';
import {
  blocks,
  editorOf,
  endOfBlock,
  LAUNCH_ID,
  observeViewport,
  opened,
  place,
  textBox,
  unchanged,
  uploadImage,
  violations,
  written,
} from './support';

const OTHER_DOCUMENT = '11111111-2222-4333-8444-555555555555';
const MISSING = '99999999-2222-4333-8444-555555555555';

let viewport: ReturnType<typeof observeViewport>;
beforeEach(() => {
  toast.dismiss();
  viewport = observeViewport();
});
afterEach(() => {
  viewport.restore();
  resetDemo();
});

const shape = () => blocks().map((node) => (node.type === 'image' ? 'image' : pmLines([node])[0]));
const picture = (blob: string, source: string) =>
  `<img data-doc-image="" data-blob="${blob}" data-source="${source}" alt="Venue map" width="640" height="480">`;

function paste(html: string, text = ''): void {
  const values: Record<string, string> = { 'text/html': html, 'text/plain': text };
  const clipboardData = { getData: (type: string) => values[type] ?? '', files: [], types: ['text/html'] };
  act(() => void fireEvent.paste(textBox(), { clipboardData }));
}

/** Records the registrations and holds each until the test lets it go. */
function held() {
  const asked: TransportRequest[] = [];
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const script: Script = async (req, pass) => {
    if (req.method === 'POST' && req.path.endsWith('/images')) {
      asked.push(req);
      await gate;
    }
    return pass();
  };
  return { asked, script, release: () => act(async () => release()) };
}

describe('copying a picture', () => {
  it('puts its blob and document on the clipboard, never its address, and pastes here at once', async () => {
    const registered = held();
    const doc = await opened({ script: registered.script });
    const { blobId, src } = await uploadImage(LAUNCH_ID);
    act(() => void editorOf().commands.insertContentAt(endOfBlock(editorOf(), 0) + 1, { type: 'image', attrs: { src, alt: 'Venue map' } }));
    let pos = -1;
    editorOf().state.doc.descendants((node, at) => void (node.type.name === 'image' && (pos = at)));
    act(() => textBox().blur());
    act(() => void editorOf().commands.setNodeSelection(pos));

    const clip: Record<string, string> = {};
    const clipboardData = {
      clearData: () => {},
      setData: (type: string, value: string) => void (clip[type] = value),
    };
    act(() => void fireEvent.copy(textBox(), { clipboardData }));
    expect(clip['text/html']).toContain(`data-blob="${blobId}"`);
    expect(clip['text/html']).toContain(`data-source="${LAUNCH_ID}"`);
    expect(clip['text/html']).not.toContain('src=');
    expect(clip['text/html']).not.toContain('/v1/');
    expect(clip['text/plain']).toBe('');

    place(endOfBlock(editorOf(), 2));
    paste(clip['text/html']);
    expect(shape()).toEqual(['Launch plan', 'image', 'Venue', 'image', '']);
    expect(blocks()[3].attrs).toMatchObject({ src, alt: 'Venue map' });
    await doc.settle();
    expect(registered.asked).toEqual([]);
    expect(await violations()).toEqual([]);
  }, 20000);

  it('registers one of another document before it arrives, where the paste was, as one undo step', async () => {
    const registered = held();
    const doc = await opened({ script: registered.script });
    const { blobId, src } = await uploadImage(null);
    place(endOfBlock(editorOf(), 0));
    const before = written();
    paste(`<p> map:</p>${picture(blobId, OTHER_DOCUMENT)}`);
    await waitFor(() => expect(registered.asked).toHaveLength(1));
    expect(registered.asked[0].body).toEqual({ blobId, sourceAssetId: OTHER_DOCUMENT });
    expect(unchanged(before)).toBe(true);
    expect(textBox().querySelector('[data-image-upload]') === null).toBe(true);

    // Typing before the place while it waits.
    place(1);
    act(() => void editorOf().commands.insertContent('The '));
    await registered.release();
    await waitFor(() => expect(shape()).toEqual(['The Launch planmap:', 'image', 'Venue']));
    expect(blocks()[1].attrs).toMatchObject({ src, alt: 'Venue map', width: 640, height: 480 });
    expect(await violations()).toEqual([]);
    await doc.settle();
    act(() => void editorOf().commands.undo());
    expect(shape()).toEqual(['The Launch plan', 'Venue']);
  }, 20000);

  it('pastes the description of one the server does not have, and says so', async () => {
    await opened();
    place(endOfBlock(editorOf(), 1));
    paste(picture(MISSING, OTHER_DOCUMENT));
    await waitFor(() => expect(shape()).toEqual(['Launch plan', 'VenueVenue map']));
    expect(await screen.findByText(PICTURE_NOT_COPIED)).toBeTruthy();
    expect(await violations()).toEqual([]);
  }, 20000);

  it('takes only the description of one that does not say where it is from, or is made up', async () => {
    await opened();
    place(endOfBlock(editorOf(), 1));
    paste(picture('not-a-blob', OTHER_DOCUMENT));
    paste(`<img data-doc-image="" data-blob="${MISSING}" alt=" plan">`);
    expect(shape()).toEqual(['Launch plan', 'VenueVenue mapplan']);
  }, 20000);

  it('adds nothing when the person may no longer edit, and says so', async () => {
    const registered = held();
    const doc = await opened({ script: registered.script });
    const { blobId } = await uploadImage(null);
    place(endOfBlock(editorOf(), 1));
    paste(picture(blobId, OTHER_DOCUMENT));
    await waitFor(() => expect(registered.asked).toHaveLength(1));
    act(() => doc.h.room.setRole(ALEX_ID, 'viewer'));
    await doc.advance(60_000);
    const before = written();
    await registered.release();
    expect(await screen.findByText(PASTE_NOT_ADDED)).toBeTruthy();
    expect(unchanged(before)).toBe(true);
  }, 20000);

  it('adds nothing into a restored document, and says so', async () => {
    const registered = held();
    const doc = await opened({ script: registered.script });
    const { blobId } = await uploadImage(null);
    place(endOfBlock(editorOf(), 1));
    paste(picture(blobId, OTHER_DOCUMENT));
    await waitFor(() => expect(registered.asked).toHaveLength(1));
    const restored = new Y.Doc();
    addParagraph(restored, 'Launch is in October');
    act(() => doc.h.room.restore(Y.encodeStateAsUpdate(restored)));
    await doc.advance(60_000);
    await registered.release();
    expect(await screen.findByText(PASTE_NOT_ADDED)).toBeTruthy();
    await doc.settle();
    expect(shape()).toEqual(['Launch is in October']);
  }, 20000);
});
