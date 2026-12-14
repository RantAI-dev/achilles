// On a phone a dialog is a tall sheet with its action in the header.
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SheetDialog, SheetDialogContent } from '../../../components/ui/sheet-dialog';
import { asPhone } from './asPhone';

let restore = () => {};
beforeEach(() => {
  restore = asPhone();
});
afterEach(() => {
  cleanup();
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
});
