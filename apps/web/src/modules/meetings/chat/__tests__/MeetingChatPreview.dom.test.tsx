import { afterEach, describe, expect, it, mock } from 'bun:test';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MeetingMessage } from '../../../../api/clients/meetings';
import type { UserProfile } from '../../../../types/achilles';
import usersFixture from '../../../../demo/fixtures/users.json';
import {
  MEETING_CHAT_PREVIEW_DISMISS_MS,
  MeetingChatPreview,
  type MeetingChatPreviewProps,
  type MeetingChatPreviewTimers,
} from '../MeetingChatPreview';

const SELF = usersFixture[0];
const PEER = usersFixture[1];

function getUserById(id: string): UserProfile {
  const found = usersFixture.find((u) => u.id === id);
  if (found) return found as unknown as UserProfile;
  return { id, name: id, initials: '??', role: 'Unknown', avatarColor: '#888888', status: 'available' } as unknown as UserProfile;
}

function msg(overrides: Partial<MeetingMessage> & { seq: number }): MeetingMessage {
  return {
    id: `live-${overrides.seq}`,
    meetingId: 'm-preview',
    sessionNumber: 1,
    senderId: PEER.id,
    body: `live message ${overrides.seq}`,
    createdAt: '2036-06-15T02:10:00.000Z',
    ...overrides,
  };
}

/** A manual clock: timers never fire on their own, a test fires the pending one itself. */
class FakeTimers implements MeetingChatPreviewTimers {
  private nextId = 1;
  readonly pending = new Map<number, { callback: () => void; delayMs: number }>();

  setTimeout = (callback: () => void, delayMs: number): unknown => {
    const id = this.nextId;
    this.nextId += 1;
    this.pending.set(id, { callback, delayMs });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.pending.delete(handle as number);
  };

  fireNext(): void {
    const entry = this.pending.entries().next().value;
    if (!entry) throw new Error('no pending timer to fire');
    const [id, timer] = entry;
    this.pending.delete(id);
    act(() => timer.callback());
  }

  get delays(): number[] {
    return [...this.pending.values()].map((t) => t.delayMs);
  }
}

interface Harness {
  timers: FakeTimers;
  onOpenChat: ReturnType<typeof mock>;
  props(overrides?: Partial<MeetingChatPreviewProps>): MeetingChatPreviewProps;
}

function makeHarness(): Harness {
  const timers = new FakeTimers();
  const onOpenChat = mock(() => {});
  return {
    timers,
    onOpenChat,
    props: (overrides = {}) => ({
      liveMessage: null,
      currentUserId: SELF.id,
      panelOpen: false,
      canPreview: true,
      connected: true,
      getUserById,
      onOpenChat,
      timers,
      ...overrides,
    }),
  };
}

function renderPreview(harness: Harness, props: Partial<MeetingChatPreviewProps> = {}) {
  return render(
    <div className="relative">
      <MeetingChatPreview {...harness.props(props)} />
    </div>
  );
}

function rerenderPreview(
  view: ReturnType<typeof render>,
  harness: Harness,
  props: Partial<MeetingChatPreviewProps>
) {
  view.rerender(
    <div className="relative">
      <MeetingChatPreview {...harness.props(props)} />
    </div>
  );
}

function card(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>('[data-meeting-chat-preview]');
  if (!el) throw new Error('preview card not rendered');
  return el;
}

function announcementRegion(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>('[aria-live="polite"]');
  if (!el) throw new Error('announcement region not rendered');
  return el;
}

afterEach(() => {
  cleanup();
});

describe('MeetingChatPreview', () => {
  it('a card that went away under the pointer does not hold the next one', async () => {
    const harness = makeHarness();
    const view = renderPreview(harness, { liveMessage: msg({ seq: 1 }) });
    await userEvent.hover(card(view.container));
    expect(harness.timers.delays).toEqual([]);
    rerenderPreview(view, harness, { liveMessage: msg({ seq: 1 }), panelOpen: true });
    rerenderPreview(view, harness, { liveMessage: msg({ seq: 1 }) });
    rerenderPreview(view, harness, { liveMessage: msg({ seq: 2 }) });
    expect(card(view.container).textContent).toContain('live message 2');
    expect(harness.timers.delays).toEqual([MEETING_CHAT_PREVIEW_DISMISS_MS]);
  });

  it('stays while the focus is inside, also after the pointer has come and gone', async () => {
    const harness = makeHarness();
    const view = renderPreview(harness, { liveMessage: msg({ seq: 1 }) });
    act(() => screen.getByRole('button', { name: 'Dismiss message preview' }).focus());
    await userEvent.hover(card(view.container));
    await userEvent.unhover(card(view.container));
    expect(harness.timers.delays).toEqual([]);
    act(() => screen.getByRole('button', { name: /live message 1/ }).focus());
    expect(harness.timers.delays).toEqual([]);
    act(() => (document.activeElement as HTMLElement).blur());
    expect(harness.timers.delays).toEqual([MEETING_CHAT_PREVIEW_DISMISS_MS]);
  });

  it('goes away with its announcement when the log is reset', () => {
    const harness = makeHarness();
    const view = renderPreview(harness, { liveMessage: msg({ seq: 1 }) });
    rerenderPreview(view, harness, { liveMessage: null });
    expect(view.container.querySelector('[data-meeting-chat-preview]')).toBeNull();
    expect(announcementRegion(view.container).textContent).toBe('');
  });

  it('a card dismissed under the pointer gives the focus to the Chat button', async () => {
    const harness = makeHarness();
    const view = render(
      <div>
        <button data-meeting-panel-button="chat">Chat</button>
        <MeetingChatPreview {...harness.props({ liveMessage: msg({ seq: 1 }) })} />
      </div>
    );
    expect(card(view.container)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss message preview' }));
    expect(view.container.querySelector('[data-meeting-chat-preview]')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Chat' }));
  });

  it('shows a live message from someone else without taking focus, and announces it once', () => {
    const harness = makeHarness();
    const { container } = renderPreview(harness, { liveMessage: msg({ seq: 1, body: 'hello there' }) });

    expect(screen.getByText(PEER.name)).toBeTruthy();
    expect(screen.getByText('hello there')).toBeTruthy();
    expect(card(container).className).toContain('w-[min(320px,55%)]');
    expect(screen.getByText('hello there').className).toContain('line-clamp-2');
    expect(card(container).hasAttribute('data-controls')).toBe(false);
    expect(container.querySelector('[data-controls]')).toBeNull();
    expect(document.activeElement).toBe(document.body);

    const region = announcementRegion(container);
    expect(region.textContent).toBe(`${PEER.name}: hello there`);
    expect(harness.timers.delays).toEqual([MEETING_CHAT_PREVIEW_DISMISS_MS]);
    expect(MEETING_CHAT_PREVIEW_DISMISS_MS).toBe(5000);
  });

  it('a newer live message replaces it and restarts the clock; the same one is not announced again', () => {
    const harness = makeHarness();
    const first = msg({ seq: 1, body: 'first live' });
    const view = renderPreview(harness, { liveMessage: first });
    const region = announcementRegion(view.container);
    const firstSpan = region.firstChild;

    rerenderPreview(view, harness, { liveMessage: msg({ seq: 1, body: 'first live' }) });
    expect(region.textContent).toBe(`${PEER.name}: first live`);
    expect(region.firstChild).toBe(firstSpan);
    expect(harness.timers.pending.size).toBe(1);

    rerenderPreview(view, harness, { liveMessage: msg({ seq: 2, body: 'second live' }) });
    expect(screen.queryByText('first live')).toBeNull();
    expect(screen.getByText('second live')).toBeTruthy();
    expect(region.textContent).toBe(`${PEER.name}: second live`);
    expect(region.firstChild).not.toBe(firstSpan);
    expect(harness.timers.pending.size).toBe(1);
  });

  it('goes away after five seconds', () => {
    const harness = makeHarness();
    const { container } = renderPreview(harness, { liveMessage: msg({ seq: 1, body: 'brief hello' }) });
    expect(screen.getByText('brief hello')).toBeTruthy();

    harness.timers.fireNext();
    expect(screen.queryByText('brief hello')).toBeNull();
    expect(container.querySelector('[data-meeting-chat-preview]')).toBeNull();
    expect(harness.timers.pending.size).toBe(0);
  });

  it('waits while the pointer is on it, then the clock runs again on leave', () => {
    const harness = makeHarness();
    const { container } = renderPreview(harness, { liveMessage: msg({ seq: 1, body: 'hover me' }) });

    fireEvent.pointerEnter(card(container));
    expect(harness.timers.pending.size).toBe(0);
    expect(screen.getByText('hover me')).toBeTruthy();

    fireEvent.pointerLeave(card(container));
    expect(harness.timers.delays).toEqual([5000]);
    harness.timers.fireNext();
    expect(screen.queryByText('hover me')).toBeNull();
  });

  it('waits while focus is in it, then the clock runs again on blur', async () => {
    const user = userEvent.setup();
    const harness = makeHarness();
    const { container } = renderPreview(harness, { liveMessage: msg({ seq: 1, body: 'focus me' }) });
    const dismiss = screen.getByRole('button', { name: 'Dismiss message preview' });

    await user.click(dismiss.parentElement!.querySelector('button') as HTMLElement);
    expect(harness.onOpenChat).toHaveBeenCalledTimes(1);
    expect(harness.timers.pending.size).toBe(0);

    await user.unhover(card(container));
    expect(harness.timers.pending.size).toBe(0);
    fireEvent.focusOut(dismiss, { relatedTarget: null });
    expect(harness.timers.delays).toEqual([5000]);
    harness.timers.fireNext();
    expect(screen.queryByText('focus me')).toBeNull();
    expect(container.querySelector('[data-meeting-chat-preview]')).toBeNull();
  });

  it('clicking opens Chat and the button dismisses', async () => {
    const user = userEvent.setup();
    const harness = makeHarness();
    renderPreview(harness, { liveMessage: msg({ seq: 1, body: 'click to open' }) });

    await user.click(screen.getByText('click to open'));
    expect(harness.onOpenChat).toHaveBeenCalledTimes(1);
    expect(screen.getByText('click to open')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Dismiss message preview' }));
    expect(screen.queryByText('click to open')).toBeNull();
    expect(harness.timers.pending.size).toBe(0);
  });

  it('does not show while Chat is open, and closing the panel does not resurrect it', () => {
    const harness = makeHarness();
    const view = renderPreview(harness, { liveMessage: msg({ seq: 1, body: 'panel is open' }), panelOpen: true });
    expect(screen.queryByText('panel is open')).toBeNull();
    expect(announcementRegion(view.container).textContent).toBe('');
    expect(harness.timers.pending.size).toBe(0);

    rerenderPreview(view, harness, { liveMessage: msg({ seq: 1, body: 'panel is open' }), panelOpen: false });
    expect(screen.queryByText('panel is open')).toBeNull();

    // Arrived while closed, then the panel opens: gone at once, stage region silent, no return.
    const harness2 = makeHarness();
    const view2 = renderPreview(harness2, { liveMessage: msg({ seq: 5, body: 'seen in stage' }) });
    expect(screen.getByText('seen in stage')).toBeTruthy();
    rerenderPreview(view2, harness2, { liveMessage: msg({ seq: 5, body: 'seen in stage' }), panelOpen: true });
    expect(screen.queryByText('seen in stage')).toBeNull();
    expect(announcementRegion(view2.container).textContent).toBe('');
    rerenderPreview(view2, harness2, { liveMessage: msg({ seq: 5, body: 'seen in stage' }), panelOpen: false });
    expect(screen.queryByText('seen in stage')).toBeNull();
  });

  it('does not show for the own message, or when nothing arrived live', () => {
    const harness = makeHarness();
    const view = renderPreview(harness, { liveMessage: msg({ seq: 1, senderId: SELF.id, body: 'my own words' }) });
    expect(screen.queryByText('my own words')).toBeNull();
    expect(announcementRegion(view.container).textContent).toBe('');
    expect(harness.timers.pending.size).toBe(0);

    // A load or a catch-up never becomes a live message, so the preview stays empty.
    rerenderPreview(view, harness, { liveMessage: null });
    expect(view.container.querySelector('[data-meeting-chat-preview]')).toBeNull();
  });

  it('does not show before the person joined, and a disconnect removes it at once', () => {
    const harness = makeHarness();
    const view = renderPreview(harness, { liveMessage: msg({ seq: 1, body: 'before join' }), connected: false });
    expect(screen.queryByText('before join')).toBeNull();

    rerenderPreview(view, harness, { liveMessage: msg({ seq: 1, body: 'before join' }), connected: true });
    expect(screen.queryByText('before join')).toBeNull();

    const harness2 = makeHarness();
    const view2 = renderPreview(harness2, { liveMessage: msg({ seq: 2, body: 'while connected' }) });
    expect(screen.getByText('while connected')).toBeTruthy();
    rerenderPreview(view2, harness2, { liveMessage: msg({ seq: 2, body: 'while connected' }), connected: false });
    expect(screen.queryByText('while connected')).toBeNull();
    expect(harness2.timers.pending.size).toBe(0);
  });

  it('a kick (canPreview goes false) removes it at once', () => {
    const harness = makeHarness();
    const view = renderPreview(harness, { liveMessage: msg({ seq: 1, body: 'until kicked' }) });
    expect(screen.getByText('until kicked')).toBeTruthy();

    rerenderPreview(view, harness, { liveMessage: msg({ seq: 1, body: 'until kicked' }), canPreview: false });
    expect(screen.queryByText('until kicked')).toBeNull();
    expect(announcementRegion(view.container).textContent).toBe('');
    expect(harness.timers.pending.size).toBe(0);

    // And one that arrives after the kick never shows.
    rerenderPreview(view, harness, { liveMessage: msg({ seq: 2, body: 'after kick' }), canPreview: false });
    expect(screen.queryByText('after kick')).toBeNull();
  });

  it('a fresh mount for another meeting starts from nothing (the switch case)', () => {
    const harness = makeHarness();
    const first = renderPreview(harness, { liveMessage: msg({ seq: 1, body: 'first meeting words' }) });
    expect(screen.getByText('first meeting words')).toBeTruthy();
    first.unmount();

    renderPreview(harness, { liveMessage: null });
    expect(screen.queryByText('first meeting words')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Dismiss message preview' })).toBeNull();
  });
});
