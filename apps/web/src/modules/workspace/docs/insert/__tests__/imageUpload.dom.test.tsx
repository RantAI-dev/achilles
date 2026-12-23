// Adding images: choose, paste or drop, a placeholder while they upload, and the insert at the end.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import * as Y from 'yjs';
import { ApiError } from '../../../../../api/errors';
import type { TransportRequest } from '../../../../../api/http';
import { addParagraph, fragmentOf, pmLines, textAt } from '../../../../../lib/docSync/__tests__/support/docs';
import { ALEX_ID, JORDAN_ID, resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import type { Screen } from '../../__tests__/screenHarness';
import { imagesPart } from '../images';
import {
  blocks,
  editorOf,
  endOfBlock,
  LAUNCH_ID,
  observeViewport,
  opened,
  place,
  pngFile,
  textBox,
  violations,
} from './support';

let viewport: ReturnType<typeof observeViewport>;
beforeEach(() => void (viewport = observeViewport()));
afterEach(() => {
  viewport.restore();
  resetDemo();
});

const picker = () => document.querySelector<HTMLInputElement>('input[type="file"][data-image-input]')!;
const choose = (...files: File[]) => act(async () => void fireEvent.change(picker(), { target: { files } }));
const placeholders = () => [...textBox().querySelectorAll<HTMLElement>('[data-image-upload]')];
const imageNodes = () => blocks().filter((node) => node.type === 'image');
const shape = () => blocks().map((node) => (node.type === 'image' ? 'image' : pmLines([node])[0]));

/** Holds the requests `match` names until the test lets them go. */
function gate(match: (req: TransportRequest) => boolean) {
  let release = () => {};
  let fail = (_: unknown) => {};
  const held = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  held.catch(() => {});
  const seen: TransportRequest[] = [];
  const script = async (req: TransportRequest, pass: () => Promise<unknown>) => {
    seen.push(req);
    if (match(req)) await held;
    return pass();
  };
  return { script, seen, release: () => act(async () => release()), fail: (error: unknown) => act(async () => fail(error)) };
}

const registers = (req: TransportRequest) => req.method === 'POST' && req.path.endsWith('/images');
const inits = (req: TransportRequest) => req.path === '/v1/workspace/uploads';

/** The caret at the end of the first line. */
const caretInFirstLine = () => place(endOfBlock(editorOf(), 0));

async function inserted(doc: Screen, count = 1) {
  await waitFor(() => expect(imageNodes()).toHaveLength(count));
  await doc.settle();
}

describe('adding an image', () => {
  it('has a toolbar button and a slash item that open the file choice', async () => {
    await opened();
    let opens = 0;
    picker().click = () => void (opens += 1);
    const toolbar = screen.getByRole('toolbar', { name: 'Text formatting' });
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Image' }));
    const item = imagesPart.slashItems!.find((slash) => slash.label === 'Image')!;
    expect(item.group).toBe('insert');
    item.run(editorOf());
    expect(opens).toBe(2);
    expect(picker().accept).toBe('image/jpeg,image/png,image/webp,image/gif');
    expect(picker().multiple).toBe(true);
  }, 20000);

  it('registers on this document before it inserts, with the size from the answer', async () => {
    const held = gate(registers);
    const doc = await opened({ script: held.script });
    caretInFirstLine();
    await choose(pngFile('venue.png'));
    await waitFor(() => expect(held.seen.some(registers)).toBe(true));
    await doc.settle();
    // Nothing is in the document before the answer to the registration.
    expect(imageNodes()).toHaveLength(0);
    expect(placeholders()).toHaveLength(1);
    expect(placeholders()[0].textContent).toContain('venue.png');
    expect(within(placeholders()[0]).getByRole('button', { name: 'Cancel' })).toBeTruthy();

    await held.release();
    await inserted(doc);
    const register = held.seen.find(registers)!;
    expect(register.path).toBe(`/v1/workspace/assets/${LAUNCH_ID}/images`);
    const { blobId } = register.body as { blobId: string };
    expect(imageNodes()[0].attrs).toMatchObject({ src: `/v1/blobs/${blobId}`, width: 640, height: 480, alt: null });
    expect(placeholders()).toHaveLength(0);
    expect(shape()).toEqual(['Launch plan', 'image', 'Venue']);
    expect(await violations()).toEqual([]);
    expect(fragmentOf(doc.h.room.doc).toString()).toContain(blobId);
  }, 20000);

  it('takes pasted and dropped files, at the caret and at the place of the drop', async () => {
    const doc = await opened();
    caretInFirstLine();
    const clipboardData = new DataTransfer();
    clipboardData.items.add(pngFile('pasted.png', 10, 10));
    await act(async () => {
      textBox().dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    await inserted(doc);
    expect(shape()).toEqual(['Launch plan', 'image', 'Venue']);

    const view = editorOf().view;
    view.posAtCoords = () => ({ pos: editorOf().state.doc.content.size - 1, inside: -1 });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(pngFile('dropped.png', 20, 20));
    const event = new DragEvent('drop', { bubbles: true, cancelable: true });
    // happy-dom drops the `dataTransfer` it is given.
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
    await act(async () => void view.dom.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    await inserted(doc, 2);
    expect(shape().slice(0, 4)).toEqual(['Launch plan', 'image', 'Venue', 'image']);
    // There is a place to type after an image at the end.
    expect(blocks().at(-1)?.type).toBe('paragraph');
  }, 20000);

  it('keeps the order of the files, and takes ten at a time', async () => {
    const doc = await opened();
    caretInFirstLine();
    await choose(...Array.from({ length: 12 }, (_, i) => pngFile(`photo-${i}.png`, 100 + i, 100)));
    await inserted(doc, 10);
    expect(imageNodes().map((node) => node.attrs!.width)).toEqual(Array.from({ length: 10 }, (_, i) => 100 + i));
    expect(await screen.findByText('Only 10 images can be added at a time.')).toBeTruthy();
  }, 30000);

  it('says why a file is not taken', async () => {
    const held = gate(() => false);
    await opened({ script: held.script, mount: { uploadLimits: { maxBytes: 20, storageConfigured: true } } });
    await choose(new File(['hello'], 'notes.txt', { type: 'text/plain' }));
    expect(await screen.findByText('"notes.txt" is not a JPEG, PNG, WebP or GIF image.')).toBeTruthy();
    await choose(pngFile('huge.png'));
    expect(await screen.findByText('"huge.png" is larger than the 20 B limit for one file.')).toBeTruthy();
    expect(held.seen.some(inits)).toBe(false);
    expect(placeholders()).toHaveLength(0);
  }, 20000);

  it('shows a failure with "Try again" and "Remove", and neither writes by itself', async () => {
    let refuse = true;
    const doc = await opened({
      script: async (req, pass) => {
        if (refuse && registers(req)) {
          throw new ApiError({ status: 409, code: 'workspace_storage_limit_reached', message: 'No room is left.' });
        }
        return pass();
      },
    });
    caretInFirstLine();
    await choose(pngFile('venue.png'), pngFile('map.png'));
    await waitFor(() => expect(within(textBox()).getAllByRole('button', { name: 'Try again' })).toHaveLength(2));
    expect(imageNodes()).toHaveLength(0);
    expect(placeholders()[0].textContent).toContain('No room is left.');

    fireEvent.click(within(placeholders()[1]).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(placeholders()).toHaveLength(1));
    refuse = false;
    fireEvent.click(within(placeholders()[0]).getByRole('button', { name: 'Try again' }));
    await inserted(doc);
    expect(placeholders()).toHaveLength(0);
  }, 20000);

  it('cancels an upload and drops its blob', async () => {
    const held = gate(registers);
    const doc = await opened({ script: held.script });
    await choose(pngFile('venue.png'));
    await waitFor(() => expect(held.seen.some(registers)).toBe(true));
    fireEvent.click(within(placeholders()[0]).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(held.seen.some((req) => req.method === 'DELETE')).toBe(true));
    await held.release();
    await doc.settle();
    expect(placeholders()).toHaveLength(0);
    expect(imageNodes()).toHaveLength(0);
  }, 20000);
});

describe('the place of an upload', () => {
  async function uploading(lines = ['Launch plan', 'Venue']) {
    const held = gate(registers);
    const doc = await opened({ script: held.script, lines });
    caretInFirstLine();
    await choose(pngFile('venue.png'));
    await waitFor(() => expect(held.seen.some(registers)).toBe(true));
    const other = doc.h.tab(JORDAN_ID).open(LAUNCH_ID);
    await act(() => doc.h.settle());
    const theirs = () => other.getSnapshot().doc!;
    const remote = async (change: (doc: Y.Doc) => void) => {
      act(() => change(theirs()));
      await doc.advance(1_000);
    };
    return { doc, held, theirs, remote };
  }

  it('follows the text while another person types before it, and only this person sees it', async () => {
    const { doc, held, theirs, remote } = await uploading();
    expect(fragmentOf(theirs()).toString()).not.toContain('image');
    await remote((other) => other.transact(() => textAt(other, 0).insert(0, 'The ')));
    await remote((other) => {
      const first = new Y.XmlElement('paragraph');
      first.insert(0, [new Y.XmlText('Draft')]);
      other.transact(() => fragmentOf(other).insert(0, [first]));
    });
    expect(shape()).toEqual(['Draft', 'The Launch plan', 'Venue']);
    // The placeholder is after the paragraph that was chosen, which moved down.
    const boxes = [...textBox().children];
    expect(boxes.indexOf(placeholders()[0])).toBe(2);
    await held.release();
    await inserted(doc);
    expect(shape()).toEqual(['Draft', 'The Launch plan', 'image', 'Venue']);
  }, 20000);

  it('takes the nearest place when the paragraph is deleted', async () => {
    const { doc, held, remote } = await uploading(['First', 'Second', 'Third']);
    place(endOfBlock(editorOf(), 1));
    await choose(pngFile('map.png', 30, 30));
    await remote((other) => other.transact(() => fragmentOf(other).delete(1, 1)));
    expect(shape()).toEqual(['First', 'Third']);
    await held.release();
    await inserted(doc, 2);
    expect(shape()).toEqual(['First', 'image', 'image', 'Third']);
  }, 20000);

  it('inserts nothing and says so when the person may no longer edit', async () => {
    const { doc, held } = await uploading();
    act(() => doc.h.room.setRole(ALEX_ID, 'viewer'));
    await doc.advance(60_000);
    expect(editorOf().isEditable).toBe(false);
    await held.release();
    expect(await screen.findByText('The image was not added.')).toBeTruthy();
    await doc.settle();
    expect(imageNodes()).toHaveLength(0);
    expect(placeholders()).toHaveLength(0);
  }, 20000);

  it('inserts nothing into a restored document, and says so', async () => {
    const { doc, held } = await uploading();
    const restored = new Y.Doc();
    addParagraph(restored, 'Launch is in October');
    act(() => doc.h.room.restore(Y.encodeStateAsUpdate(restored)));
    await doc.advance(60_000);
    expect(await screen.findByText('The image was not added.')).toBeTruthy();
    await held.release();
    await doc.settle();
    expect(imageNodes()).toHaveLength(0);
    expect(placeholders()).toHaveLength(0);
    expect(held.seen.some((req) => req.method === 'DELETE')).toBe(true);
  }, 20000);

  it('cancels what is not registered when the page is left', async () => {
    const { doc, held } = await uploading();
    act(() => void window.dispatchEvent(new Event('pagehide')));
    await waitFor(() => expect(held.seen.some((req) => req.method === 'DELETE')).toBe(true));
    await held.release();
    await doc.settle();
    expect(imageNodes()).toHaveLength(0);
    expect(placeholders()).toHaveLength(0);
  }, 20000);

  it('undoes the image alone, and never brings the placeholder back', async () => {
    const { doc, held } = await uploading();
    act(() => void editorOf().commands.insertContent(' for May'));
    await held.release();
    await inserted(doc);
    act(() => void editorOf().commands.undo());
    await doc.settle();
    expect(shape()).toEqual(['Launch plan for May', 'Venue']);
    expect(placeholders()).toHaveLength(0);
    act(() => void editorOf().commands.redo());
    expect(shape()).toEqual(['Launch plan for May', 'image', 'Venue']);
    expect(placeholders()).toHaveLength(0);
  }, 20000);
});
