import { afterEach, describe, expect, it, mock } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import usersFixture from '../../../demo/fixtures/users.json';
import { expectAbsent } from '../../../test/expectAbsent';
import type { UserProfile } from '../../../types/achilles';
import type { OverlayView } from '../callOverlayView';
import { CallOverlay, type CallOverlayActions } from '../CallOverlay';
import { callOf, snapshotOf, JORDAN_ID } from './callFixtures';

afterEach(() => {
  cleanup();
});

function actions(): CallOverlayActions & Record<'accept' | 'decline' | 'cancel' | 'dismiss', ReturnType<typeof mock>> {
  return { accept: mock(() => {}), decline: mock(() => {}), cancel: mock(() => {}), dismiss: mock(() => {}) } as never;
}

const JORDAN_PROFILE = usersFixture[1] as unknown as UserProfile;
const userOf = (id: string) => (id === JORDAN_ID ? JORDAN_PROFILE : null);
const video = callOf({ mediaKind: 'video' });

function incoming(over: Partial<Extract<OverlayView, { kind: 'incoming' }>> = {}): OverlayView {
  return {
    kind: 'incoming',
    call: snapshotOf(video) as never,
    title: 'Jordan Lee',
    who: 'Jordan Lee',
    silent: false,
    avatar: { kind: 'user', userId: JORDAN_ID },
    ...over,
  } as OverlayView;
}

describe('CallOverlay incoming ring', () => {
  it('accepts, accepts with audio only for a video call, and declines', () => {
    const a = actions();
    render(<CallOverlay view={incoming()} userOf={userOf} actions={a} />);
    expect(screen.getByRole('dialog', { name: 'Incoming call' })).toBeTruthy();
    expect(screen.getByText('Jordan Lee')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Accept call' }));
    expect(a.accept).toHaveBeenLastCalledWith(video.id);

    fireEvent.click(screen.getByRole('button', { name: 'Accept with audio only' }));
    expect(a.accept).toHaveBeenLastCalledWith(video.id, { audioOnly: true });

    fireEvent.click(screen.getByRole('button', { name: 'Decline call' }));
    expect(a.decline).toHaveBeenCalledWith(video.id);
  });

  it.each(['incoming', 'silent', 'waiting', 'outgoing'])('shows no Open chat button on the %s ring', (kind) => {
    const view = kind === 'silent' ? incoming({ silent: true }) : ({ ...incoming(), kind } as OverlayView);
    render(<CallOverlay view={view} userOf={userOf} actions={actions()} />);
    expect(screen.getAllByRole('button').length).toBeGreaterThan(0);
    expectAbsent(screen.queryByRole('button', { name: 'Open chat' }));
  });

  it('offers no audio-only answer on an audio call', () => {
    const audio = callOf({ mediaKind: 'audio' });
    render(<CallOverlay view={incoming({ call: snapshotOf(audio) as never })} userOf={userOf} actions={actions()} />);
    expectAbsent(screen.queryByRole('button', { name: 'Accept with audio only' }));
  });

  it('shows a silent ring as a pill with the same answers as the card and no dialog', () => {
    const a = actions();
    render(<CallOverlay view={incoming({ silent: true })} userOf={userOf} actions={a} />);
    expectAbsent(screen.queryByRole('dialog'));
    expect(screen.getByRole('status', { name: 'Silent incoming call' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Accept with audio only' }));
    expect(a.accept).toHaveBeenLastCalledWith(video.id, { audioOnly: true });
    fireEvent.click(screen.getByRole('button', { name: 'Accept call' }));
    expect(a.accept).toHaveBeenLastCalledWith(video.id);
    fireEvent.click(screen.getByRole('button', { name: 'Decline call' }));
    expect(a.decline).toHaveBeenCalledWith(video.id);
  });

  it('offers no audio-only answer on a silent audio call', () => {
    const audio = callOf({ mediaKind: 'audio' });
    render(
      <CallOverlay view={incoming({ silent: true, call: snapshotOf(audio) as never })} userOf={userOf} actions={actions()} />
    );
    expectAbsent(screen.queryByRole('button', { name: 'Accept with audio only' }));
  });

  it('shows a waiting ring as a pill with Decline only', () => {
    const a = actions();
    render(
      <CallOverlay
        view={{ kind: 'waiting', call: snapshotOf(video) as never, title: 'Jordan Lee' }}
        userOf={userOf}
        actions={a}
      />
    );
    expect(screen.getByText('Jordan Lee is calling')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Accept call' }));
    fireEvent.click(screen.getByRole('button', { name: 'Decline call' }));
    expect(a.decline).toHaveBeenCalledWith(video.id);
  });
});

describe('CallOverlay outgoing ring', () => {
  it('names the callee and cancels the call', () => {
    const a = actions();
    render(
      <CallOverlay
        view={{ kind: 'outgoing', call: snapshotOf(video) as never, title: 'Jordan Lee' }}
        userOf={userOf}
        actions={a}
      />
    );
    expect(screen.getByText('Jordan Lee')).toBeTruthy();
    expect(screen.getByText(/Ringing/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel call' }));
    expect(a.cancel).toHaveBeenCalledWith(video.id);
  });
});

describe('CallOverlay lines', () => {
  it('shows the ended line and asks for dismiss after 4 s', async () => {
    const a = actions();
    render(<CallOverlay view={{ kind: 'ended', line: 'Declined' }} userOf={userOf} actions={a} />);
    expect(screen.getByRole('status').textContent).toBe('Declined');
    await waitFor(() => expect(a.dismiss).toHaveBeenCalledTimes(1), { timeout: 6000 });
  }, 10_000);

  it('shows "Answered on another device" for 3 s and then hides it', async () => {
    render(<CallOverlay view={{ kind: 'notice', text: 'Answered on another device' }} userOf={userOf} actions={actions()} />);
    expect(screen.getByText('Answered on another device')).toBeTruthy();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 3_100));
    });
    expectAbsent(screen.queryByText('Answered on another device'));
  }, 10_000);
});
