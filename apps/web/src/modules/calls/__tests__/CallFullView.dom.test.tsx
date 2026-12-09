import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AchillesProvider } from '../../../store/AchillesContext';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { DEFAULT_STAGE_VIEW } from '../../meetings/stage/stageLayout';
import { CallFullView, type CallFullViewProps } from '../CallFullView';
import { barOf, fakeMediaSession, recorder, twoPeopleSnapshot, userOf } from './callViewFixtures';
import type { StageViewState } from '../../meetings/stage/stageLayout';

// happy-dom has no Fullscreen API: each test stubs what the view calls, and the stubs restore after.
type Doc = Document & { fullscreenElement: Element | null };
const doc = document as Doc;
const realEnabled = Object.getOwnPropertyDescriptor(document, 'fullscreenEnabled');
const realElement = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
const realExit = (document as Document & { exitFullscreen?: unknown }).exitFullscreen;
const realRequest = Element.prototype.requestFullscreen;

function setFullscreenElement(element: Element | null) {
  Object.defineProperty(document, 'fullscreenElement', { value: element, configurable: true });
  document.dispatchEvent(new Event('fullscreenchange'));
}

let requested = 0;
let exited = 0;

beforeEach(() => {
  requested = 0;
  exited = 0;
  Object.defineProperty(document, 'fullscreenEnabled', { value: true, configurable: true });
  Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
  Element.prototype.requestFullscreen = async function requestFullscreen(this: Element) {
    requested += 1;
    setFullscreenElement(this);
  };
  (document as unknown as { exitFullscreen: () => Promise<void> }).exitFullscreen = async () => {
    exited += 1;
    setFullscreenElement(null);
  };
});

afterEach(() => {
  cleanup();
  if (realEnabled) Object.defineProperty(document, 'fullscreenEnabled', realEnabled);
  else delete (document as unknown as Record<string, unknown>).fullscreenEnabled;
  if (realElement) Object.defineProperty(document, 'fullscreenElement', realElement);
  else delete (document as unknown as Record<string, unknown>).fullscreenElement;
  (document as unknown as { exitFullscreen?: unknown }).exitFullscreen = realExit;
  Element.prototype.requestFullscreen = realRequest;
});

function mountFull(over: Partial<CallFullViewProps> = {}) {
  const media = fakeMediaSession();
  const props: CallFullViewProps = {
    title: 'Jordan Lee',
    elapsed: '02:30',
    snapshot: twoPeopleSnapshot(),
    userOf,
    stage: DEFAULT_STAGE_VIEW,
    onStageChange: recorder<[StageViewState]>(),
    bar: barOf(media),
    onMinimize: recorder(),
    placement: 'body',
    ringing: false,
    ...over,
  };
  const view = () => (
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <CallFullView {...props} />
    </AchillesProvider>
  );
  const utils = render(view());
  return { props, media, rerender: (next: Partial<CallFullViewProps>) => utils.rerender(
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <CallFullView {...props} {...next} />
    </AchillesProvider>
  ) };
}

describe('CallFullView', () => {
  it('fills the window with the stage, the title and the timer', () => {
    mountFull();
    expect(screen.getByRole('region', { name: 'Stage' })).toBeTruthy();
    expect(screen.getByText('02:30')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Stage' }).getAttribute('data-mode')).toBe('auto');
  });

  it('minimizes the call from its header', () => {
    const { props } = mountFull();
    fireEvent.click(screen.getByRole('button', { name: 'Minimize call' }));
    expect(props.onMinimize.calls.length).toBe(1);
  });

  it('hides the fullscreen button where the browser cannot do fullscreen', () => {
    Object.defineProperty(document, 'fullscreenEnabled', { value: false, configurable: true });
    mountFull();
    expect(screen.queryByRole('button', { name: 'Enter full screen' })).toBeNull();
  });

  it('enters and leaves browser fullscreen from the toggle', async () => {
    mountFull();
    fireEvent.click(screen.getByRole('button', { name: 'Enter full screen' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Exit full screen' })).toBeTruthy());
    expect(requested).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Exit full screen' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Enter full screen' })).toBeTruthy());
    expect(exited).toBe(1);
  });

  it('leaves fullscreen when a new ring arrives, so the ring card shows', async () => {
    const { rerender } = mountFull();
    fireEvent.click(screen.getByRole('button', { name: 'Enter full screen' }));
    await waitFor(() => expect(doc.fullscreenElement).not.toBeNull());

    rerender({ ringing: true });
    await waitFor(() => expect(exited).toBe(1));
  });

  it('stays in fullscreen while a ring that was already there is still showing', async () => {
    const { rerender } = mountFull({ ringing: true });
    fireEvent.click(screen.getByRole('button', { name: 'Enter full screen' }));
    await waitFor(() => expect(doc.fullscreenElement).not.toBeNull());
    rerender({ ringing: true });
    expect(exited).toBe(0);
  });

  it('gives every button an accessible name', () => {
    mountFull();
    const buttons = screen.getAllByRole('button');
    expect(buttons.length).toBeGreaterThan(5);
    for (const button of buttons) {
      expect((button.getAttribute('aria-label') ?? button.textContent ?? '').trim().length).toBeGreaterThan(0);
    }
  });

  it('shows the bar notice as a status line', () => {
    mountFull({ bar: barOf(fakeMediaSession(), { notice: 'Could not change the device' }) });
    expect(screen.getByRole('status').textContent).toBe('Could not change the device');
  });
});
