import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../test/expectAbsent';
import { useState } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { usePhoneBack } from '../usePhoneBack';

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

function Page({ name, open, onClose }: { name: string; open: boolean; onClose: () => void }) {
  usePhoneBack(open, onClose);
  return open ? <p>{name}</p> : null;
}

let swap: () => void = () => {};

/** The hold menu and the thread: picking "Reply in thread" closes one and opens the other at once. */
function Pages() {
  const [menu, setMenu] = useState(true);
  const [thread, setThread] = useState(false);
  swap = () => {
    setMenu(false);
    setThread(true);
  };
  return (
    <>
      <Page name="menu" open={menu} onClose={() => setMenu(false)} />
      <Page name="thread" open={thread} onClose={() => setThread(false)} />
    </>
  );
}

// Browsers move through history after the current task; happy-dom moves at once, which hides the race.
const realGo = window.history.go.bind(window.history);
beforeEach(() => {
  window.history.go = (delta?: number) => void setTimeout(() => realGo(delta), 0);
});
afterEach(() => {
  cleanup();
  window.history.go = realGo;
});

describe('usePhoneBack', () => {
  it('keeps a page that opens as another closes, and Back then closes it', async () => {
    render(<Pages />);
    await settle();
    expect(screen.getByText('menu')).toBeTruthy();

    act(() => swap());
    await settle();
    expectAbsent(screen.queryByText('menu'));
    expect(screen.getByText('thread')).toBeTruthy();

    await act(async () => window.history.back());
    await waitFor(() => expectAbsent(screen.queryByText('thread')));
  });
});
