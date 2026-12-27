// A stored image in the open document: its picture, its box, its text alternative, and no write.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, waitFor } from '@testing-library/react';
import { resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { editorOf, LAUNCH_ID, observeViewport, opened, textBox, unchanged, uploadImage, written, ydoc } from './support';

let viewport: ReturnType<typeof observeViewport>;
beforeEach(() => void (viewport = observeViewport()));
afterEach(() => {
  viewport.restore();
  resetDemo();
});

const images = () => [...textBox().querySelectorAll('img')];
const named = (name: string) => textBox().querySelector<HTMLElement>(`[role="img"][aria-label="${name}"]`);

async function insert(attrs: Record<string, unknown>) {
  await act(async () => void editorOf().commands.insertContentAt(editorOf().state.doc.content.size, { type: 'image', attrs }));
}

describe('a stored image', () => {
  it('shows its picture in a box of its size, and writes nothing to do so', async () => {
    // Its address is asked for once it is near, so the box stands until this test says so.
    viewport.restore();
    viewport = observeViewport(false);
    const doc = await opened();
    const { src } = await uploadImage(LAUNCH_ID);
    let updates = 0;
    ydoc().on('update', () => void (updates += 1));
    await insert({ src, alt: 'Venue plan', width: 640, height: 480 });
    expect(updates).toBe(1);
    const before = written();

    const box = named('Venue plan')!;
    expect(box.style.aspectRatio).toBe('640 / 480');
    expect(box.style.width).toBe('640px');
    act(() => viewport.arrive());
    await waitFor(() => expect(images()).toHaveLength(1));
    await doc.settle();
    const [image] = images();
    expect(image.getAttribute('alt')).toBe('Venue plan');
    expect(image.getAttribute('width')).toBe('640');
    expect(image.getAttribute('src')).toMatch(/^blob:/);
    expect(image.getAttribute('draggable')).toBe('false');
    expect(unchanged(before)).toBe(true);
    expect(updates).toBe(1);
    // The signed address stays out of the document.
    expect(JSON.stringify(editorOf().getJSON())).not.toContain('blob:');
  }, 20000);

  it('shows its text alternative when it cannot load', async () => {
    await opened();
    const { src } = await uploadImage(null);
    await insert({ src, alt: 'Seating chart' });
    await waitFor(() => expect(named('Seating chart')?.textContent).toBe('Seating chart'));
    expect(images()).toHaveLength(0);
    const before = written();
    expect(unchanged(before)).toBe(true);
  }, 20000);

  it('asks for an address only near the viewport', async () => {
    viewport.restore();
    viewport = observeViewport(false);
    const paths: string[] = [];
    const doc = await opened({ script: (req, pass) => (paths.push(req.path), pass()) });
    const { src } = await uploadImage(LAUNCH_ID);
    await insert({ src, alt: 'Far away' });
    await doc.settle();
    const asked = () => paths.filter((path) => path.endsWith('/download'));
    expect(asked()).toHaveLength(0);
    act(() => viewport.arrive());
    await waitFor(() => expect(asked()).toHaveLength(1));
    await waitFor(() => expect(images()).toHaveLength(1));
  }, 20000);

  it('asks once again when the address has expired, then gives up', async () => {
    const paths: string[] = [];
    const doc = await opened({ script: (req, pass) => (paths.push(req.path), pass()) });
    const { src } = await uploadImage(LAUNCH_ID);
    await insert({ src, alt: 'Venue plan' });
    await waitFor(() => expect(images()).toHaveLength(1));
    const asked = () => paths.filter((path) => path.endsWith('/download')).length;
    const before = written();
    expect(asked()).toBe(1);

    const first = images()[0].getAttribute('src');
    act(() => void fireEvent.error(images()[0]));
    await waitFor(() => expect(asked()).toBe(2));
    await waitFor(() => expect(images()[0]?.getAttribute('src')).not.toBe(first));
    act(() => void fireEvent.error(images()[0]));
    await waitFor(() => expect(images()).toHaveLength(0));
    expect(named('Venue plan')?.textContent).toBe('Venue plan');
    await doc.settle();
    expect(asked()).toBe(2);
    expect(unchanged(before)).toBe(true);
  }, 20000);
});
