import { afterEach, describe, expect, it, mock } from 'bun:test';
import { fireEvent, render, screen } from '@testing-library/react';
import { WorkDrawer } from '../../workDetail/WorkDrawer';
import { setPeekMode, WorkPeekContext, type PeekMode } from '../../workDetail/workPeek';
import { expectAbsent } from '../../../../test/expectAbsent';

const drawer = (mode: PeekMode | null, onClose = mock(() => {})) => {
  render(
    <WorkPeekContext.Provider value={{ mode, back: 'My work' }}>
      <WorkDrawer label="Q4L-1 details" itemKey="Q4L-1" onClose={onClose}>
        <p>Body</p>
      </WorkDrawer>
    </WorkPeekContext.Provider>
  );
  return onClose;
};

describe('Work peek modes', () => {
  afterEach(() => localStorage.clear());

  it('opens as a dialog in a center peek and closes on Esc', () => {
    const onClose = drawer('center');
    expect(screen.getByRole('dialog', { name: 'Q4L-1 details' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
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
