import { afterEach, describe, expect, it } from 'bun:test';
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster, toast } from 'sonner';
import { useMyWorkViews } from '../myWorkViews';
import { ViewTabs } from '../ViewTabs';

afterEach(() => localStorage.clear());

/** What has the keyboard focus, as short text: comparing DOM nodes makes a failure report hang. */
const focused = () => {
  const el = document.activeElement as HTMLElement | null;
  return el ? `${el.getAttribute('role') ?? el.tagName.toLowerCase()}:${el.getAttribute('aria-label') ?? el.textContent ?? ''}` : 'none';
};

function mountTabs() {
  const control: { undo?: () => void; bump?: () => void } = {};
  const Host: React.FC = () => {
    const views = useMyWorkViews('u1');
    const [focusRequest, setFocusRequest] = React.useState(0);
    control.bump = () => setFocusRequest((n) => n + 1);
    return (
      <ViewTabs
        views={views.views}
        current={views.current}
        onSelect={views.select}
        onAdd={views.add}
        onRename={(id, name) => views.update(id, { name })}
        onDuplicate={views.duplicate}
        onDelete={(id) => {
          const undo = views.remove(id);
          control.undo = undo;
          // As the page does: a toast with Undo, which asks for the focus back on the open tab.
          toast('Deleted', { action: { label: 'Undo', onClick: () => { undo(); setFocusRequest((n) => n + 1); } } });
        }}
        focusRequest={focusRequest}
      />
    );
  };
  render(
    <>
      <Host />
      <input aria-label="Search" />
      <Toaster />
    </>
  );
  return control;
}

const options = () => screen.getByRole('button', { name: /^Edit .* view$/ });

async function choose(item: string) {
  await userEvent.click(options());
  await userEvent.click(await screen.findByRole('menuitem', { name: item }));
}

describe('ViewTabs', () => {
  it('keeps only tabs inside the tab list', () => {
    mountTabs();
    const list = screen.getByRole('tablist', { name: 'Views' });
    const inside = Array.from(list.querySelectorAll('button, input, [role]'));
    expect(inside.every((el) => el.getAttribute('role') === 'tab')).toBe(true);
    expect(within(list).queryByRole('button', { name: /^Edit .* view$/ }) === null).toBe(true);
  });

  it('gives the open tab the focus after rename, duplicate, delete and Undo', async () => {
    const control = mountTabs();
    await choose('Rename');
    const field = await screen.findByRole('textbox', { name: 'View name' });
    await waitFor(() => expect(focused()).toBe('input:View name'));
    fireEvent.change(field, { target: { value: 'Mine' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(focused()).toBe('tab:Mine'));

    await choose('Rename');
    fireEvent.keyDown(await screen.findByRole('textbox', { name: 'View name' }), { key: 'Escape' });
    await waitFor(() => expect(focused()).toBe('tab:Mine'));

    await choose('Duplicate');
    await waitFor(() => expect(focused()).toBe('tab:Mine copy'));

    await choose('Delete view');
    await waitFor(() => expect(focused()).toBe('tab:Mine'));

    // Through the toast from the keyboard: the toast hands the focus back as it goes, and the open tab must end with it.
    const undoButton = await screen.findByRole('button', { name: 'Undo' });
    act(() => undoButton.focus());
    // The toast sends the focus back to where it came from the moment it leaves the toast. A browser runs that
    // after a focus that pulls it straight out to a tab, so the toast has to let go before the tab takes it.
    const straightOut: string[] = [];
    const watch = (e: FocusEvent) => {
      const to = e.relatedTarget as HTMLElement | null;
      if ((e.target as HTMLElement).closest('[data-sonner-toaster]') && to?.getAttribute('role') === 'tab') straightOut.push(to.textContent ?? '');
    };
    document.addEventListener('focusout', watch, true);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(focused()).toBe('tab:Mine copy'));
    document.removeEventListener('focusout', watch, true);
    expect(straightOut).toEqual([]);
  });

  it('leaves the focus where the person clicks after a rename', async () => {
    mountTabs();
    await choose('Rename');
    await screen.findByRole('textbox', { name: 'View name' });
    await waitFor(() => expect(focused()).toBe('input:View name'));
    await userEvent.click(screen.getByRole('textbox', { name: 'Search' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(focused()).toBe('input:Search');
    await userEvent.keyboard('abc');
    expect((screen.getByRole('textbox', { name: 'Search' }) as HTMLInputElement).value).toBe('abc');
  });

  it('leaves the focus on another tab clicked during a rename', async () => {
    mountTabs();
    await choose('Rename');
    await waitFor(() => expect(focused()).toBe('input:View name'));
    await userEvent.click(screen.getByRole('tab', { name: 'Board' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(focused()).toBe('tab:Board');
  });

  it('renames a view that was just added', async () => {
    mountTabs();
    await userEvent.click(screen.getByRole('button', { name: 'Add a view' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Board' }));
    const field = await screen.findByRole('textbox', { name: 'View name' });
    await waitFor(() => expect(focused()).toBe('input:View name'));
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(focused()).toBe('tab:Board 2'));

    await choose('Rename');
    const again = await screen.findByRole('textbox', { name: 'View name' });
    await waitFor(() => expect(focused()).toBe('input:View name'));
    fireEvent.change(again, { target: { value: 'Launch board' } });
    fireEvent.keyDown(again, { key: 'Enter' });
    expect(await screen.findByRole('tab', { name: 'Launch board' })).toBeTruthy();
  });

  it('gives a second copy a free name', async () => {
    mountTabs();
    await choose('Duplicate');
    await userEvent.click(screen.getByRole('tab', { name: 'Table' }));
    await choose('Duplicate');
    expect(screen.getByRole('tab', { name: 'Table copy 2' })).toBeTruthy();
  });
});
