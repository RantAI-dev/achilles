import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { AchillesProvider } from '../../../store/AchillesContext';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { expectAbsent } from '../../../test/expectAbsent';
import { DEFAULT_STAGE_VIEW } from '../../meetings/stage/stageLayout';
import { CallFloatingWindow, type CallFloatingWindowProps } from '../CallFloatingWindow';
import type { FloatingCallBarState } from '../CallControls';
import { barOf, fakeMediaSession, recorder, twoPeopleSnapshot, userOf } from './callViewFixtures';
import { resetCallWindowInset, setCallWindowReservation } from '../state/callWindowInset';
import type { CallCorner } from '../state/callView';
import type { StageViewState } from '../../meetings/stage/stageLayout';

afterEach(() => {
  cleanup();
  resetCallWindowInset();
});

function mountWindow(over: Partial<CallFloatingWindowProps> = {}) {
  const media = fakeMediaSession();
  const props: CallFloatingWindowProps = {
    title: 'Jordan Lee',
    elapsed: '01:05',
    corner: 'br',
    snapshot: twoPeopleSnapshot(),
    userOf,
    stage: DEFAULT_STAGE_VIEW,
    onStageChange: recorder<[StageViewState]>(),
    bar: barOf(media),
    onCorner: recorder<[CallCorner]>(),
    onExpand: recorder(),
    ...over,
  };
  render(
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <CallFloatingWindow {...props} />
    </AchillesProvider>
  );
  return { props, media };
}

describe('CallFloatingWindow', () => {
  it('shows the title, the timer and the people in a compact stage', () => {
    mountWindow();
    expect(screen.getByText('Jordan Lee', { selector: 'p' })).toBeTruthy();
    expect(screen.getByText('01:05')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Stage' }).getAttribute('data-layout')).toBe('speaker');
  });

  it('says when your own connection is poor or lost, and nothing about a good one', () => {
    const own = (connectionQuality?: 'poor' | 'lost') => {
      const snapshot = twoPeopleSnapshot();
      return {
        ...snapshot,
        participants: snapshot.participants.map((p) => (p.isLocal ? { ...p, connectionQuality } : p)),
      };
    };
    mountWindow({ snapshot: own('poor') });
    expect(screen.getByText('Your connection is poor')).toBeTruthy();
    cleanup();
    mountWindow({ snapshot: own('lost') });
    expect(screen.getByText('Connection lost')).toBeTruthy();
    cleanup();
    mountWindow({ snapshot: own() });
    expect(screen.queryByText(/connection/i) === null).toBe(true);
  });

  it('expands the call from the header button', () => {
    const { props } = mountWindow();
    fireEvent.click(screen.getByRole('button', { name: 'Expand call' }));
    expect(props.onExpand.calls.length).toBe(1);
  });

  it('opens the chat from its header, next to Expand', () => {
    const { props } = mountWindow({ onOpenChat: recorder() });
    fireEvent.click(screen.getByRole('button', { name: 'Open chat' }));
    expect(props.onOpenChat?.calls.length).toBe(1);
  });

  it('shows no Open chat button when there is no chat to open', () => {
    mountWindow();
    expectAbsent(screen.queryByRole('button', { name: 'Open chat' }));
  });

  it('moves to the neighbouring corner with the arrow keys on the move handle', () => {
    const { props } = mountWindow({ corner: 'br' });
    const handle = screen.getByRole('button', { name: 'Move call window' });
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(props.onCorner.calls.at(-1)).toEqual(['bl']);
    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(props.onCorner.calls.at(-1)).toEqual(['tr']);
    fireEvent.keyDown(handle, { key: 'Enter' });
    expect(props.onCorner.calls.length).toBe(2);
  });

  it('snaps to the corner nearest the pointer on release', () => {
    const { props } = mountWindow({ corner: 'br' });
    const handle = screen.getByRole('button', { name: 'Move call window' });
    Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 900, clientY: 700 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 300, clientY: 100 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 300, clientY: 100 });
    expect(props.onCorner.calls.at(-1)).toEqual(['tl']);
  });

  it('shows the bar notice on the window, inside it, as a status line', () => {
    mountWindow({ bar: barOf(fakeMediaSession(), { notice: 'Could not change the device' }) });
    expect(screen.getByRole('status').textContent).toBe('Could not change the device');
  });

  it('hands a mic toggle to the bar and keeps the mic name', () => {
    const media = fakeMediaSession();
    const bar = barOf(media, { micOn: true });
    mountWindow({ bar });
    fireEvent.click(screen.getByRole('button', { name: 'Mute microphone' }));
    expect(bar.onToggleMic.calls.length).toBe(1);
  });

  it('gives every button an accessible name', () => {
    mountWindow();
    const buttons = screen.getAllByRole('button');
    expect(buttons.length).toBeGreaterThan(3);
    for (const button of buttons) {
      expect((button.getAttribute('aria-label') ?? button.textContent ?? '').trim().length).toBeGreaterThan(0);
    }
  });

  it('shows the camera toggle only for a video call', () => {
    mountWindow({ bar: barOf(fakeMediaSession(), { videoCall: false }) });
    expectAbsent(screen.queryByRole('button', { name: 'Turn camera on' }));
  });

  it('lifts a bottom window above the strip the page reserves', () => {
    act(() => setCallWindowReservation({}, 120));
    mountWindow({ corner: 'br' });
    expect(screen.getByRole('region', { name: 'Call window' }).style.bottom).toBe('120px');
  });

  it('uses the meeting wording for every label when given, and leaves in one press', () => {
    const bar = barOf(fakeMediaSession());
    mountWindow({
      bar,
      labels: {
        window: 'Meeting window',
        move: 'Move meeting window',
        expand: 'Back to meeting',
        leave: 'Leave meeting',
        leaveText: 'Leave',
      },
    });
    const region = screen.getByRole('region', { name: 'Meeting window' });
    expect(within(region).getByRole('button', { name: 'Move meeting window' })).toBeTruthy();
    expect(within(region).getByRole('button', { name: 'Back to meeting' })).toBeTruthy();
    const leave = within(region).getByRole('button', { name: 'Leave meeting' });
    expect(leave.textContent?.trim()).toBe('Leave');
    fireEvent.click(leave);
    expect(bar.onHangUp.calls.length).toBe(1);
  });

  it('keeps the call wording by default, including the hang-up button', () => {
    mountWindow();
    const region = screen.getByRole('region', { name: 'Call window' });
    const hangUp = within(region).getByRole('button', { name: 'Hang up' });
    expect(hangUp.textContent?.trim()).toBe('Hang up');
  });

  it('shows the status slot in the header and the children slot above the footer', () => {
    mountWindow({
      status: <span>REC 01:23</span>,
      children: <p>Your microphone is off until you choose.</p>,
    });
    const region = screen.getByRole('region', { name: 'Call window' });
    expect(within(region).getByText('REC 01:23')).toBeTruthy();
    expect(within(region).getByText('Your microphone is off until you choose.')).toBeTruthy();
  });

  it('runs on the narrow bar alone, with no share or react actions', () => {
    const bar: FloatingCallBarState = {
      media: fakeMediaSession(),
      videoCall: true,
      micOn: true,
      camOn: false,
      notice: null,
      onError: recorder<[string]>(),
      onToggleMic: recorder(),
      onToggleCamera: recorder(),
      onHangUp: recorder(),
    };
    mountWindow({ bar });
    fireEvent.click(screen.getByRole('button', { name: 'Mute microphone' }));
    expect(bar.onToggleMic.calls.length).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Hang up' }));
    expect(bar.onHangUp.calls.length).toBe(1);
  });

  it('leaves a top window where its corner puts it', () => {
    act(() => setCallWindowReservation({}, 120));
    mountWindow({ corner: 'tr' });
    expect(screen.getByRole('region', { name: 'Call window' }).style.bottom).toBe('');
  });
});
