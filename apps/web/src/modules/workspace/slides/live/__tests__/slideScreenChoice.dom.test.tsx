// Who gets the new slide screen, and what is loaded for those who did not choose it.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { driveRuntime, mountDrive, openWorkspaceAsset, PersonaSwitcher, resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { isSheetEditorOn, isSlideEditorOn, SLIDE_CHOICE_KEY, useShowsSlideScreen } from '../../../docs/liveEditor';
import { comesWith } from '../../../live/__tests__/comesWith';
import { LiveSlideScreen } from '../LiveSlideScreen';
import { DECK_ID, openDeck, opened, root } from './slideHarness';

const SERVER_DOOR = ['workspace', 'docs.versions'];
const PROTOTYPE = /This editor is a prototype/;

afterEach(() => resetDemo());

const choose = () => localStorage.setItem(SLIDE_CHOICE_KEY, 'on');
const menu = () => screen.queryByRole('button', { name: 'Editor options' });
const oldScreen = () => screen.findByRole('button', { name: /^Present/ }, { timeout: 8000 });

function open(access: NonNullable<Parameters<typeof mountDrive>[1]>['access']) {
  mountDrive(driveRuntime([]), { extra: <PersonaSwitcher />, access });
  act(() => openWorkspaceAsset!(DECK_ID));
}

const Probe = () => {
  useShowsSlideScreen(undefined, null);
  return null;
};

describe('the choice of the slide screen', () => {
  it('is off until a browser chooses it, and no session is asked for', async () => {
    const doc = openDeck({ chosen: false });
    await oldScreen();
    await doc.settle();
    expect([menu() === null, root() === null, isSlideEditorOn(), doc.loads(), doc.h.room.connections.length]).toStrictEqual([true, true, false, 0, 0]);
  }, 20000);

  it('is set and taken back by the address, and is its own choice', () => {
    window.history.replaceState(null, '', '/workspace?slide-editor=on&q=plan#top');
    const view = render(<Probe />);
    expect([isSlideEditorOn(), isSheetEditorOn()]).toStrictEqual([true, false]);
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/workspace?q=plan#top');
    view.unmount();
    window.history.replaceState(null, '', '/workspace?slide-editor=off');
    render(<Probe />);
    expect([isSlideEditorOn(), window.location.search]).toStrictEqual([false, '']);
  });

  it('shows the new screen, and the menu goes back to the old one at once', async () => {
    const doc = await opened();
    await userEvent.click(screen.getByRole('button', { name: 'Editor options' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Use the old screen' }));
    await oldScreen();
    expect([menu() === null, isSlideEditorOn()]).toStrictEqual([true, false]);
    await doc.advance(1_000);
    expect(doc.h.room.live().length).toBe(0);
  }, 20000);

  it('takes the place of the card on the server door, only when chosen', async () => {
    open({ capabilities: SERVER_DOOR, migrated: SERVER_DOOR });
    await screen.findByText("This file can't be opened here yet.");
    expect(menu() === null).toBe(true);
    cleanup();
    resetDemo();
    choose();
    open({ capabilities: SERVER_DOOR, migrated: SERVER_DOOR });
    await screen.findByRole('button', { name: 'Editor options' }, { timeout: 8000 });
    expect(screen.queryByText("This file can't be opened here yet.") === null).toBe(true);
  }, 20000);

  it('has no prototype note above it', async () => {
    choose();
    open({ capabilities: SERVER_DOOR, migrated: SERVER_DOOR, hybrid: true });
    await screen.findByRole('button', { name: 'Editor options' }, { timeout: 8000 });
    expect(screen.queryByText(PROTOTYPE) === null).toBe(true);
  }, 20000);

  it('is not for a door without the document socket', async () => {
    choose();
    open({ capabilities: ['workspace'], migrated: ['workspace'] });
    await screen.findByText("This file can't be opened here yet.");
    expect(root() === null).toBe(true);
  }, 20000);
});

describe('the screen that is loaded when it is shown', () => {
  it('says that it loads, and offers another try when that fails', async () => {
    let broken = true;
    const Stub = () => <p>The deck itself</p>;
    const load = () => (broken ? Promise.reject(new Error('chunk')) : Promise.resolve({ default: Stub }));
    render(<LiveSlideScreen assetId={DECK_ID} title="Kickoff" load={load} />);
    expect(screen.getByRole('status').textContent).toBe('Loading slides…');
    await screen.findByText('The editor could not be loaded');
    broken = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => screen.getByText('The deck itself'));
  });

  it('offers the old screen when the screen itself cannot be loaded', async () => {
    choose();
    render(<LiveSlideScreen assetId={DECK_ID} title="Kickoff" load={() => Promise.reject(new Error('chunk'))} />);
    await screen.findByText('The editor could not be loaded');
    await userEvent.click(screen.getByRole('button', { name: 'Use the old screen' }));
    expect(isSlideEditorOn()).toBe(false);
  });

  it.each([
    'modules/workspace/slides/live/LiveSlideScreen.tsx',
    'modules/workspace/drive/AssetEditorRoute.tsx',
    'modules/workspace/views/SlideView.tsx',
    'modules/workspace/docs/liveEditor.ts',
    'modules/workspace/docs/docSessions.ts',
  ])('brings no yjs and no slide editor with %s', (entry) => {
    const { files, packages } = comesWith(entry);
    expect([...packages].filter((name) => name === 'yjs' || name.startsWith('y-') || name.startsWith('@tiptap'))).toEqual([]);
    expect([...files].filter((name) => /workspace\/slides\/(screen|model|edit|text)\/|live\/SlideScreen/.test(name))).toEqual([]);
  });
});
