// The Drive on the demo door with the socket of the kickoff deck played by the fake room.
import { act, screen, waitFor } from '@testing-library/react';
import type { DeckModel } from '../../model/deckModel';
import { openWorkspaceAsset, mountDrive, PersonaSwitcher } from '../../../drive/__tests__/demoDriveHarness';
import { screenSetup, type Screen, type ScreenOptions } from '../../../docs/__tests__/screenHarness';
import { SLIDE_CHOICE_KEY } from '../../../docs/liveEditor';
import { change, slidesOf } from '../../screen/__tests__/support';

export const DECK_ID = '9e7fbcf7-b955-5fbb-9cbe-11b93ffa78af';

export interface SlideScreenOptions extends Omit<ScreenOptions, 'lines'> {
  /** What the room's deck holds before anybody joins: two slides without it. */
  fill?: (model: DeckModel) => void;
}

/** Opens the kickoff deck in the Drive. */
export function openDeck(options: SlideScreenOptions = {}): Screen {
  const { screen: doc, runtime } = screenSetup({ ...options, lines: [] });
  change(doc.h, options.fill ?? slidesOf(2));
  options.before?.(doc.h);
  if (options.chosen !== false) localStorage.setItem(SLIDE_CHOICE_KEY, 'on');
  // The test window has no print dialog.
  window.print = () => {};
  mountDrive(runtime, { extra: <PersonaSwitcher />, ...options.mount });
  act(() => openWorkspaceAsset!(DECK_ID));
  return doc;
}

export const root = () => document.querySelector<HTMLElement>('[data-slide-screen]');

/** Delivers what is on the wire and lets the screen finish. */
export async function settle(doc: Screen, ms = 40): Promise<void> {
  await doc.settle();
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  await doc.settle();
}

/** The screen with its deck on it. */
export async function opened(options: SlideScreenOptions = {}): Promise<Screen> {
  const doc = openDeck(options);
  await screen.findByRole('button', { name: 'Editor options' }, { timeout: 8000 });
  await waitFor(() => {
    if (doc.loads() === 0) throw new Error('the sync client was not asked for');
  });
  await doc.settle();
  await screen.findByRole('listbox', {}, { timeout: 8000 });
  await settle(doc);
  return doc;
}
