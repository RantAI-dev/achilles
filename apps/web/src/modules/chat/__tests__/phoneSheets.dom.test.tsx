// On a phone a dialog is a tall sheet with its action in the header.
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SheetDialog, SheetDialogContent } from '../../../components/ui/sheet-dialog';
import { asPhone } from './asPhone';
import { PHONE_QUERY } from '../../../lib/phone';

// happy-dom never ends a CSS animation, and a closing sheet waits for its own before it goes, so
// focus would only come back when an earlier test file happened to leave motion off.
const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

let restore = () => {};
beforeEach(() => {
  restore = asPhone();
  document.head.append(noMotion);
});
afterEach(() => {
  cleanup();
  noMotion.remove();
  restore();
});

describe('a sheet on a phone', () => {
  it('keeps the end of a sheet above the keyboard, and hands focus back when it closes', async () => {
    const original = window.visualViewport;
    const view = Object.assign(new EventTarget(), { height: window.innerHeight - 300, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: view });
    try {
      const sheet = (open: boolean) => (
        <>
          <button type="button">Opener</button>
          <SheetDialog open={open} onOpenChange={() => {}}>
            <SheetDialogContent title="Add members" description="Pick people">
              <p>Last person</p>
            </SheetDialogContent>
          </SheetDialog>
        </>
      );
      const { rerender } = render(sheet(false));
      const opener = screen.getByRole('button', { name: 'Opener' });
      opener.focus();
      rerender(sheet(true));
      expect((await screen.findByText('Last person')).parentElement!.style.paddingBottom).toBe('300px');
      rerender(sheet(false));
      await waitFor(() => expect(document.activeElement === opener).toBe(true), { timeout: 3000 });
    } finally {
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: original });
    }
  });

  it('keeps Cancel and the action in a sheet header, and the action follows its form', async () => {
    const onSubmit = mock((e: React.FormEvent) => e.preventDefault());
    const onOpenChange = mock(() => {});
    const sheet = (disabled: boolean) => (
      <SheetDialog open onOpenChange={onOpenChange}>
        <SheetDialogContent title="New group" description="Pick people" action={{ label: 'Create', disabled, form: 'f' }}>
          <form id="f" onSubmit={onSubmit} />
        </SheetDialogContent>
      </SheetDialog>
    );
    const { rerender } = render(sheet(true));
    expect((screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement).disabled).toBe(true);
    rerender(sheet(false));
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('shows why an action failed above the scrolling body, not inside it', async () => {
    render(
      <SheetDialog open onOpenChange={() => {}}>
        <SheetDialogContent title="New group" description="Pick people" error="The server said no">
          <div data-testid="body" className="min-h-0 flex-1 overflow-y-auto">
            <p>A long list</p>
          </div>
        </SheetDialogContent>
      </SheetDialog>
    );
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('The server said no');
    expect(alert.closest('.overflow-y-auto')).toBeNull();
    expect(screen.getByTestId('body').contains(alert)).toBe(false);
  });

  it('closes on browser Back and leaves the page behind it', async () => {
    const onOpenChange = mock(() => {});
    window.history.replaceState(null, '', '/chat');
    render(
      <SheetDialog open onOpenChange={onOpenChange}>
        <SheetDialogContent title="Add members" description="Pick people">
          <p>People</p>
        </SheetDialogContent>
      </SheetDialog>
    );
    await screen.findByText('People');
    // The sheet's own history entry is added after the first effects.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    act(() => window.history.back());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(window.location.pathname).toBe('/chat');
  });

  it('goes New chat, New group, Back: the group sheet closes and focus returns to New chat', async () => {
    window.history.replaceState(null, '', '/chat');
    let show: 'dm' | 'group' | null = null;
    const view = () => (
      <>
        <button type="button" onClick={() => { show = 'dm'; rerender(view()); }}>
          New chat
        </button>
        <SheetDialog open={show === 'dm'} onOpenChange={(open) => { if (!open) { show = null; rerender(view()); } }}>
          <SheetDialogContent title="New chat" description="Pick a person">
            <button type="button" onClick={() => { show = 'group'; rerender(view()); }}>
              New group
            </button>
          </SheetDialogContent>
        </SheetDialog>
        <SheetDialog open={show === 'group'} onOpenChange={(open) => { if (!open) { show = null; rerender(view()); } }}>
          <SheetDialogContent title="New group" description="Pick people">
            <p>People for the group</p>
          </SheetDialogContent>
        </SheetDialog>
      </>
    );
    const { rerender } = render(view());
    const newChat = screen.getByRole('button', { name: 'New chat' });
    newChat.focus();
    fireEvent.click(newChat);
    fireEvent.click(await screen.findByRole('button', { name: 'New group' }));
    await screen.findByText('People for the group');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.getByText('People for the group')).toBeTruthy();

    act(() => window.history.back());
    await waitFor(() => expect(show).toBeNull());
    expect(window.location.pathname).toBe('/chat');
    await waitFor(() => expect(document.activeElement === newChat).toBe(true), { timeout: 3000 });
  });
});

describe('a sheet when the window crosses the phone width', () => {
  it('keeps the page up when the content hears the change before the root', () => {
    restore();
    const original = window.matchMedia;
    let phone = false;
    const heard: Array<() => void> = [];
    window.matchMedia = ((query: string) =>
      ({
        get matches() {
          return query === PHONE_QUERY && phone;
        },
        media: query,
        addEventListener: (_: string, fn: () => void) => heard.push(fn),
        removeEventListener: (_: string, fn: () => void) => heard.splice(heard.indexOf(fn), 1),
      }) as unknown as MediaQueryList);
    try {
      render(
        <SheetDialog open={false} onOpenChange={() => {}}>
          <SheetDialogContent title="New folder" description="Name it">
            <p>Body</p>
          </SheetDialogContent>
        </SheetDialog>
      );
      phone = true;
      // The content subscribed first, so it hears the change first, and each query's event is its own task.
      for (const fn of [...heard]) act(() => fn());
      expect(document.body.textContent).not.toContain('must be used within');
    } finally {
      cleanup();
      window.matchMedia = original;
      restore = asPhone();
    }
  });
});
