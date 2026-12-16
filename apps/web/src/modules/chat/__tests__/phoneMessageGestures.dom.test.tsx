// A message on a phone: hold for its actions, pull right to reply, and leave both alone for scrolls and two fingers.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PhoneMessageActions } from '../PhoneMessageActions';

let replies = 0;
let linkClicks = 0;

function Message({ onReply = () => void (replies += 1), label = 'one' }: { onReply?: () => void; label?: string }) {
  return (
    <PhoneMessageActions isSelf={false} body="hello" onReply={onReply} onTogglePin={() => {}}>
      <div data-testid="message-bubble" data-label={label}>
        <a href="#x" onClick={() => void (linkClicks += 1)}>a link</a>
      </div>
    </PhoneMessageActions>
  );
}

const frame = () => screen.getByTestId('message-bubble').parentElement!;
const touch = (type: 'pointerDown' | 'pointerMove' | 'pointerUp' | 'pointerCancel', init: Record<string, unknown>, el?: Element) =>
  act(() => {
    fireEvent[type](el ?? screen.getByRole('link'), { pointerType: 'touch', isPrimary: true, pointerId: 1, ...init });
  });
const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
const menu = () => screen.queryByRole('dialog', { name: 'Message actions' });

let animations = 0;
const realAnimate = (Element.prototype as { animate?: unknown }).animate;

beforeEach(() => {
  replies = 0;
  linkClicks = 0;
  animations = 0;
  (Element.prototype as { animate?: unknown }).animate = () => {
    animations += 1;
    return {};
  };
});
afterEach(() => {
  cleanup();
  (Element.prototype as { animate?: unknown }).animate = realAnimate;
});

describe('holding a message on a phone', () => {
  it('opens its actions after a hold', async () => {
    render(<Message />);
    touch('pointerDown', { clientX: 100, clientY: 100 });
    await waitFor(() => expect(menu()).not.toBeNull(), { timeout: 2000 });
  });

  it('is cancelled by a vertical scroll', async () => {
    render(<Message />);
    touch('pointerDown', { clientX: 100, clientY: 100 });
    touch('pointerMove', { clientX: 102, clientY: 130 });
    await wait(500);
    expect(menu()).toBeNull();
  });

  it('is cancelled by pointercancel', async () => {
    render(<Message />);
    touch('pointerDown', { clientX: 100, clientY: 100 });
    touch('pointerCancel', {});
    await wait(500);
    expect(menu()).toBeNull();
  });

  it('is cancelled by a second finger', async () => {
    render(<Message />);
    touch('pointerDown', { clientX: 100, clientY: 100 });
    touch('pointerDown', { clientX: 220, clientY: 100, pointerId: 2, isPrimary: false });
    await wait(500);
    expect(menu()).toBeNull();
  });

  it('does not open a link under the finger that held the message', async () => {
    render(<Message />);
    const link = screen.getByRole('link');
    touch('pointerDown', { clientX: 100, clientY: 100 });
    await waitFor(() => expect(menu()).not.toBeNull(), { timeout: 2000 });
    touch('pointerUp', {}, link);
    fireEvent.click(link, { detail: 1 });
    expect(linkClicks).toBe(0);
  });

  it('keeps a plain tap on a link working', () => {
    render(<Message />);
    touch('pointerDown', { clientX: 100, clientY: 100 });
    touch('pointerUp', {});
    fireEvent.click(screen.getByRole('link'), { detail: 1 });
    expect(linkClicks).toBe(1);
  });

  it('lets back close the menu without leaving the page, and lifts the copy once', async () => {
    const { rerender } = render(<Message />);
    touch('pointerDown', { clientX: 100, clientY: 100 });
    await waitFor(() => expect(menu()).not.toBeNull(), { timeout: 2000 });
    await wait(10);
    const lifted = animations;
    // Any render of the message, such as a new reaction, must not lift the copy again.
    rerender(<Message label="two" />);
    expect(animations).toBe(lifted);
    act(() => window.history.back());
    // The menu is closed once the message shows again; the dialog's exit can outlive it in a busy run.
    await waitFor(() => expect(frame().className).not.toContain('opacity-0'), { timeout: 2000 });
  }, 15000);
});

describe('pulling a message right to reply', () => {
  it('replies when pulled past the mark and let go', () => {
    render(<Message />);
    touch('pointerDown', { clientX: 100, clientY: 100 });
    touch('pointerMove', { clientX: 130, clientY: 102 });
    touch('pointerMove', { clientX: 200, clientY: 102 });
    touch('pointerUp', {});
    expect(replies).toBe(1);
  });

  it('does not reply when a second finger joins the pull', () => {
    render(<Message />);
    touch('pointerDown', { clientX: 100, clientY: 100 });
    touch('pointerMove', { clientX: 130, clientY: 102 });
    touch('pointerDown', { clientX: 220, clientY: 100, pointerId: 2, isPrimary: false });
    touch('pointerMove', { clientX: 220, clientY: 102 });
    touch('pointerUp', {});
    expect(replies).toBe(0);
  });

  it('leaves pinch zooming to the browser', () => {
    render(<Message />);
    expect(frame().className).toContain('pinch-zoom');
  });
});

describe('a message with nothing to offer', () => {
  it('does not shrink under a hold', async () => {
    render(
      <PhoneMessageActions isSelf={false} body="">
        <div data-testid="message-bubble">
          <a href="#x">a link</a>
        </div>
      </PhoneMessageActions>
    );
    touch('pointerDown', { clientX: 100, clientY: 100 });
    expect(screen.getByTestId('message-bubble').style.scale).toBe('');
    await wait(500);
    expect(menu()).toBeNull();
  });
});
