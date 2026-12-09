import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { useIdleControls } from '../useIdleControls';

afterEach(() => {
  cleanup();
  // Input modality is page-wide state; end every test as if the last input was a key.
  fireEvent.keyDown(document.body, { key: 'Shift' });
});

const IDLE_MS = 50;

function Harness({ enabled = true }: { enabled?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const visible = useIdleControls(ref, { idleMs: IDLE_MS, enabled });
  return (
    <div ref={ref} data-testid="stage" data-visible={visible ? 'yes' : 'no'}>
      <div data-controls>
        <button type="button" aria-label="Mute">
          M
        </button>
        <button type="button" aria-label="Layout" aria-expanded={false}>
          L
        </button>
      </div>
    </div>
  );
}

const stage = () => screen.getByTestId('stage');
const isVisible = () => stage().getAttribute('data-visible') === 'yes';
const quiet = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('useIdleControls', () => {
  it('starts visible, then hides after idleMs with no activity', async () => {
    render(<Harness />);
    expect(isVisible()).toBe(true);
    await waitFor(() => expect(isVisible()).toBe(false));
  });

  it('is always visible when disabled', async () => {
    render(<Harness enabled={false} />);
    await quiet(IDLE_MS * 2);
    expect(isVisible()).toBe(true);
  });

  it('shows again on pointermove', async () => {
    render(<Harness />);
    await waitFor(() => expect(isVisible()).toBe(false));
    act(() => {
      fireEvent.pointerMove(stage());
    });
    expect(isVisible()).toBe(true);
  });

  it('shows again on focusin, and stays visible while focus is inside [data-controls]', async () => {
    render(<Harness />);
    const mute = screen.getByRole('button', { name: 'Mute' });
    mute.focus();
    await quiet(IDLE_MS * 3);
    expect(isVisible()).toBe(true);

    act(() => {
      (mute as HTMLButtonElement).blur();
    });
    await waitFor(() => expect(isVisible()).toBe(false));
    act(() => {
      fireEvent.focusIn(mute);
    });
    expect(isVisible()).toBe(true);
  });

  it('stays visible while a control in [data-controls] is expanded', async () => {
    render(<Harness />);
    const layout = screen.getByRole('button', { name: 'Layout' });
    layout.setAttribute('aria-expanded', 'true');
    await quiet(IDLE_MS * 3);
    expect(isVisible()).toBe(true);

    layout.setAttribute('aria-expanded', 'false');
    await waitFor(() => expect(isVisible()).toBe(false));
  });

  it('hides while a control keeps focus from a mouse click (the fullscreen button after entering fullscreen)', async () => {
    render(<Harness />);
    const mute = screen.getByRole('button', { name: 'Mute' });
    act(() => {
      fireEvent.pointerDown(mute);
      mute.focus();
    });
    await waitFor(() => expect(isVisible()).toBe(false));
  });

  it('stays visible while a control has focus from the keyboard', async () => {
    render(<Harness />);
    const mute = screen.getByRole('button', { name: 'Mute' });
    act(() => {
      fireEvent.pointerDown(mute);
      fireEvent.keyDown(mute, { key: 'Tab' });
      mute.focus();
    });
    await quiet(IDLE_MS * 3);
    expect(isVisible()).toBe(true);
  });
});
