import { afterEach, describe, expect, it, mock } from 'bun:test';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WorkDrawer } from '../../workDetail/WorkDrawer';
import { setPeekMode, WorkPeekContext, type PeekMode } from '../../workDetail/workPeek';
import { expectAbsent } from '../../../../test/expectAbsent';

const drawer = (mode: PeekMode | null, onClose = mock(() => {})) => {
  render(
    <>
      <input aria-label="Add a task" />
      <WorkPeekContext.Provider value={{ mode, back: 'My work' }}>
        <WorkDrawer label="Q4L-1 details" itemKey="Q4L-1" onClose={onClose}>
          <p>Body</p>
          <input aria-label="Title" />
          <div contentEditable suppressContentEditableWarning aria-label="Description" role="textbox" tabIndex={0} />
        </WorkDrawer>
      </WorkPeekContext.Provider>
    </>
  );
  return onClose;
};

describe('Work peek modes', () => {
  afterEach(() => localStorage.clear());

  it('opens as a dialog in a center peek and closes on Esc', async () => {
    const onClose = drawer('center');
    const dialog = screen.getByRole('dialog', { name: 'Q4L-1 details' });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('keeps the focus inside the center peek and hides the page behind it', async () => {
    drawer('center');
    const dialog = screen.getByRole('dialog', { name: 'Q4L-1 details' });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    // The page behind the peek is out of reach for the keyboard and for screen readers.
    expect(screen.queryByRole('textbox', { name: 'Add a task' }) === null).toBe(true);
  });

  it('leaves Esc to a field or the text editor inside the center peek', async () => {
    const onClose = drawer('center');
    for (const name of ['Title', 'Description']) {
      const field = screen.getByRole('textbox', { name });
      field.focus();
      fireEvent.keyDown(field, { key: 'Escape' });
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(onClose).toHaveBeenCalledTimes(0);
  });

  it('moves the focus into a full page when it opens', () => {
    // The row that opened it still has the focus, as after a click in the list.
    const row = document.body.appendChild(document.createElement('button'));
    row.focus();
    drawer('page');
    row.remove();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Q4L-1 details');
  });

  it('goes back through the breadcrumb on a full page, with no second close button', () => {
    const onClose = drawer('page');
    fireEvent.click(screen.getByRole('button', { name: 'My work' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Close details' }).className).toContain('hidden');
  });

  it('closes a side peek from the line on its left', () => {
    const onClose = drawer('side');
    const closers = screen.getAllByRole('button', { name: 'Close details' });
    expect(closers).toHaveLength(2);
    fireEvent.click(closers[0]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expectAbsent(screen.queryByRole('dialog'));
  });

  it('remembers the choice on this device', () => {
    setPeekMode('page');
    expect(localStorage.getItem('achilles.work.peek')).toBe('page');
    setPeekMode('side');
  });
});
