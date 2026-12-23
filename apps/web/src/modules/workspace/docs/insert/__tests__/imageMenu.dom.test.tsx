// The small menu of a selected image: its text alternative, its width and removing it.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ALEX_ID, resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import {
  blocks,
  editorOf,
  LAUNCH_ID,
  observeViewport,
  opened,
  textBox,
  uploadImage,
  violations,
} from './support';

let viewport: ReturnType<typeof observeViewport>;
beforeEach(() => void (viewport = observeViewport()));
afterEach(() => {
  viewport.restore();
  resetDemo();
});

const menu = () => textBox().querySelector<HTMLElement>('[data-image-menu]');
const button = (name: string) => within(menu()!).getByRole('button', { name });
const imageAttrs = () => blocks().find((node) => node.type === 'image')?.attrs;
/** The position of the image, the second block. */
const at = () => editorOf().state.doc.child(0).nodeSize;
const select = () => act(() => void editorOf().commands.setNodeSelection(at()));
const key = (target: Element, name: string, more: KeyboardEventInit = {}) =>
  act(() => void fireEvent.keyDown(target, { key: name, ...more }));
const press = (name: string) => act(() => void fireEvent.click(button(name)));

async function withImage(options: Parameters<typeof opened>[0] = {}) {
  const doc = await opened(options);
  const { src } = await uploadImage(LAUNCH_ID);
  if (editorOf().isEditable) {
    await act(async () => void editorOf().commands.insertContentAt(at(), { type: 'image', attrs: { src, width: 640, height: 480 } }));
  }
  await doc.settle();
  return doc;
}

describe('a selected image', () => {
  it('offers its menu only while it is selected', async () => {
    await withImage();
    act(() => void editorOf().commands.setTextSelection(1));
    expect(menu() === null).toBe(true);
    select();
    await waitFor(() => expect(menu()).toBeTruthy());
    expect(menu()!.getAttribute('aria-label')).toBe('Image options');
    act(() => void editorOf().commands.setTextSelection(1));
    await waitFor(() => expect(menu() === null).toBe(true));
  }, 20000);

  it('sets the width and keeps the ratio', async () => {
    await withImage();
    select();
    await waitFor(() => expect(menu()).toBeTruthy());
    press('Small');
    expect(imageAttrs()).toMatchObject({ width: 240, height: 180 });
    expect(button('Small').getAttribute('aria-pressed')).toBe('true');
    press('Full width');
    expect(imageAttrs()).toMatchObject({ width: 688, height: 516 });
    press('Medium');
    expect(imageAttrs()).toMatchObject({ width: 480, height: 360 });
    expect(await violations()).toEqual([]);
    act(() => void editorOf().commands.undo());
    expect(imageAttrs()).toMatchObject({ width: 688, height: 516 });
  }, 20000);

  it('edits the text alternative', async () => {
    await withImage();
    select();
    await waitFor(() => expect(menu()).toBeTruthy());
    press('Text alternative');
    const field = within(menu()!).getByRole<HTMLInputElement>('textbox', { name: 'Text alternative' });
    expect(document.activeElement === field).toBe(true);
    fireEvent.change(field, { target: { value: '  Plan of the venue  ' } });
    act(() => void fireEvent.submit(field.closest('form')!));
    expect(imageAttrs()!.alt).toBe('Plan of the venue');
    await waitFor(() => expect(textBox().querySelector('img')?.getAttribute('alt')).toBe('Plan of the venue'));
    press('Text alternative');
    fireEvent.change(within(menu()!).getByRole('textbox'), { target: { value: '' } });
    act(() => void fireEvent.submit(menu()!.querySelector('form')!));
    expect(imageAttrs()!.alt).toBeNull();
    expect(await violations()).toEqual([]);
  }, 20000);

  it('is reached and left by keyboard, and removes the image', async () => {
    await withImage();
    // Not focused first: happy-dom's focus moves the selection to the text, which no browser does.
    select();
    await waitFor(() => expect(menu()).toBeTruthy());
    key(textBox(), 'F10', { shiftKey: true });
    expect(document.activeElement === button('Text alternative')).toBe(true);
    key(document.activeElement!, 'Escape');
    expect(document.activeElement === textBox()).toBe(true);
    key(textBox(), 'F10', { shiftKey: true });
    press('Remove image');
    expect(imageAttrs()).toBeUndefined();
    expect(document.activeElement === textBox()).toBe(true);
  }, 20000);

  it('has no menu for a person who may not edit', async () => {
    const doc = await withImage();
    select();
    await waitFor(() => expect(menu()).toBeTruthy());
    act(() => doc.h.room.setRole(ALEX_ID, 'viewer'));
    await doc.advance(60_000);
    expect(editorOf().isEditable).toBe(false);
    await waitFor(() => expect(menu() === null).toBe(true));
    expect(screen.queryByRole('group', { name: 'Image options' }) === null).toBe(true);
  }, 20000);
});
