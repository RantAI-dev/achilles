import { afterEach, describe, expect, it } from 'bun:test';
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
          control.undo = views.remove(id);
        }}
        focusRequest={focusRequest}
      />
    );
  };
  render(<Host />);
  return control;
}

const options = () => screen.getByRole('button', { name: /view options$/ });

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
    expect(within(list).queryByRole('button', { name: /view options$/ }) === null).toBe(true);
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

    act(() => {
      control.undo!();
      control.bump!();
    });
    await waitFor(() => expect(focused()).toBe('tab:Mine copy'));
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
