import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createDemoRuntime } from '../../../demo';
import { setActiveMeetingId } from '../state/meetingsNav';
import {
  ALEX_ID,
  ASYNC_FIND_TIMEOUT,
  JORDAN_ID,
  createMeetingViaApi,
  mountMeetingsPage,
  setupMeetingPageEnvironment,
  stubMatchMedia,
  teardownMeetingPageEnvironment,
} from './meetingPageHarness';

// happy-dom has no fullscreen API. These stubs keep `document.fullscreenElement` in step with
// requestFullscreen and exitFullscreen, and dispatch `fullscreenchange`, as a browser does.

let current: Element | null = null;
let restoreMatchMedia: (() => void) | null = null;

const originals = {
  fullscreenEnabled: Object.getOwnPropertyDescriptor(document, 'fullscreenEnabled'),
  fullscreenElement: Object.getOwnPropertyDescriptor(document, 'fullscreenElement'),
  exitFullscreen: (document as unknown as { exitFullscreen?: unknown }).exitFullscreen,
  requestFullscreen: (Element.prototype as unknown as { requestFullscreen?: unknown }).requestFullscreen,
};

function restoreFullscreen() {
  if (originals.fullscreenEnabled) Object.defineProperty(document, 'fullscreenEnabled', originals.fullscreenEnabled);
  else delete (document as unknown as Record<string, unknown>).fullscreenEnabled;
  if (originals.fullscreenElement) Object.defineProperty(document, 'fullscreenElement', originals.fullscreenElement);
  else delete (document as unknown as Record<string, unknown>).fullscreenElement;
  (document as unknown as Record<string, unknown>).exitFullscreen = originals.exitFullscreen;
  (Element.prototype as unknown as Record<string, unknown>).requestFullscreen = originals.requestFullscreen;
}

function stubFullscreen() {
  Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, get: () => true });
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => current });
  (document as unknown as { exitFullscreen: () => Promise<void> }).exitFullscreen = async () => {
    current = null;
    document.dispatchEvent(new Event('fullscreenchange'));
  };
  (Element.prototype as unknown as { requestFullscreen: () => Promise<void> }).requestFullscreen = async function (
    this: Element
  ) {
    current = this;
    document.dispatchEvent(new Event('fullscreenchange'));
  };
}

function stageBox(): HTMLElement {
  const box = document.querySelector<HTMLElement>('[data-stage-box]');
  if (!box) throw new Error('the stage box is not rendered');
  return box;
}

async function openJoinedMeeting(title: string) {
  const user = userEvent.setup();
  const demo = createDemoRuntime();
  const created = await createMeetingViaApi(demo, ALEX_ID, {
    title,
    kind: 'instant',
    participantIds: [JORDAN_ID],
  });
  setActiveMeetingId(created.id);
  mountMeetingsPage(demo, ALEX_ID);
  await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
  await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT);
  return user;
}

beforeEach(() => {
  setupMeetingPageEnvironment();
  current = null;
  stubFullscreen();
});

afterEach(async () => {
  current = null;
  restoreMatchMedia?.();
  restoreMatchMedia = null;
  restoreFullscreen();
  await teardownMeetingPageEnvironment();
});

describe('meeting page fullscreen', () => {
  it('the stage box is the fullscreen element, and its controls hide when idle and return on movement', async () => {
    const user = await openJoinedMeeting('Fullscreen Idle');
    await user.click(screen.getByRole('button', { name: 'Enter full screen' }));
    expect(document.fullscreenElement).toBe(stageBox());
    const bar = () => document.querySelector<HTMLElement>('[data-controls]')!;
    expect(bar().className.includes('opacity-0')).toBe(false);

    // Focus on a control keeps the bar shown, so move focus out of it before the idle wait.
    (document.activeElement as HTMLElement | null)?.blur();
    // Idle for 3 seconds (the controls hide after idleMs of no pointer or key activity).
    await new Promise((resolve) => setTimeout(resolve, 3300));
    expect(bar().className.includes('opacity-0')).toBe(true);
    // Still focusable: the buttons stay in the tab order while hidden.
    expect(screen.getByRole('button', { name: 'Leave meeting' })).toBeTruthy();

    fireEvent.pointerMove(stageBox());
    expect(bar().className.includes('opacity-0')).toBe(false);
  }, 15000);

  it('the participants sheet opens inside the fullscreen element below 1024 px', async () => {
    restoreMatchMedia = stubMatchMedia({ '(min-width: 640px)': true });
    const user = await openJoinedMeeting('Fullscreen Sheet');
    await user.click(screen.getByRole('button', { name: 'Enter full screen' }));

    await user.click(screen.getByRole('button', { name: 'Participants' }));
    const sheet = await screen.findByRole('dialog', undefined, ASYNC_FIND_TIMEOUT);
    expect(stageBox().contains(sheet)).toBe(true);
  }, 15000);
});
