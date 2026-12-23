// The Drive's start offers the unsent text of documents that may never be opened again.
import { afterEach, describe, expect, it } from 'bun:test';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PmNode } from '../../../../lib/docCodec';
import { createUnsentTextStore } from '../../../../lib/docSync/unsentText';
import { isDocEditorOn } from '../../docs/liveEditor';
import { ALEX_ID, mountDrive, resetDemo } from './demoDriveHarness';

afterEach(() => {
  sessionStorage.clear();
  resetDemo();
});

const AT = Date.parse('2026-12-20T09:30:00.000Z');

function save(page: string | undefined, assetId: string, title: string, text: string) {
  createUnsentTextStore(sessionStorage, page).save({
    userId: ALEX_ID,
    assetId,
    title,
    blocks: [{ type: 'paragraph', content: [{ type: 'text', text }] }] satisfies PmNode[],
    savedAt: AT,
  });
}

const stored = () => createUnsentTextStore(sessionStorage).list(ALEX_ID);
const lines = () =>
  screen
    .queryAllByRole('alert', { hidden: true })
    .filter((alert) => alert.textContent!.startsWith('Unsaved text from'));
const lineOf = (title: string) => lines().find((alert) => alert.textContent === `Unsaved text from ${title}`)!.parentElement!;
const press = (inside: HTMLElement, name: string) => userEvent.click(within(inside).getByRole('button', { name }));

async function driveStart() {
  mountDrive();
  await screen.findByText('Q4 Product Launch Plan');
}

describe('the Drive start', () => {
  it('shows one line for each document with stored text, with the new screen off', async () => {
    save('one', 'gone-1', 'Old budget', 'Cut travel');
    save('two', 'gone-1', 'Old budget', 'Cut catering');
    save('one', 'gone-2', 'Offsite agenda', 'Book the room');
    await driveStart();
    expect(isDocEditorOn()).toBe(false);
    expect(lines().length).toBe(2);

    await press(lineOf('Offsite agenda'), 'Show');
    const dialog = screen.getByRole('dialog', { name: 'Unsaved text' });
    expect(within(dialog).getByText('Book the room') !== null).toBe(true);
    await press(dialog, 'Done');

    await press(lineOf('Offsite agenda'), 'Discard');
    await press(screen.getByRole('dialog', { name: 'Discard unsaved text?' }), 'Discard');
    await waitFor(() => expect(lines().length).toBe(1));
    expect(stored().map((entry) => entry.assetId)).toEqual(['gone-1', 'gone-1']);
  });

  it('shows nothing when nothing is stored', async () => {
    await driveStart();
    expect(lines().length).toBe(0);
    expect(screen.queryByRole('button', { name: 'Discard' }) === null).toBe(true);
  });

  it('leaves out what this page is still saving', async () => {
    save(undefined, 'open-1', 'Being saved', 'typed just now');
    save('one', 'gone-1', 'Old budget', 'Cut travel');
    await driveStart();
    expect(lines().map((line) => line.textContent)).toEqual(['Unsaved text from Old budget']);
  });
});
