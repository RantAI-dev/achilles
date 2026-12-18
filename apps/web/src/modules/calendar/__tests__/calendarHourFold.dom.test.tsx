// Show and Fold in the hour column: each says whether its run is open, and focus moves to the
// other one after a press instead of dropping to the page body.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { HourLabels } from '../CalendarHourGrid';
import { buildHourScale, type FoldEdge } from '../hourScale';

function Column() {
  const [folded, setFolded] = useState({ early: true, late: true });
  const scale = buildHourScale(9, 18, folded);
  return (
    <TooltipProvider>
      <HourLabels
        scale={scale}
        hasSecondaryTz={false}
        formatSecondaryHour={String}
        onToggleFold={(edge: FoldEdge) => setFolded((f) => ({ ...f, [edge]: !f[edge] }))}
      />
    </TooltipProvider>
  );
}

afterEach(cleanup);

describe('hour column fold buttons', () => {
  it('exposes the state and keeps focus when a run opens and folds again', async () => {
    const user = userEvent.setup();
    render(<Column />);
    const show = screen.getByRole('button', { name: 'Show 00:00–09:00' });
    expect(show.getAttribute('aria-expanded')).toBe('false');

    show.focus();
    await user.keyboard('{Enter}');
    const fold = await screen.findByRole('button', { name: 'Fold 00:00–09:00' });
    expect(fold.getAttribute('aria-expanded')).toBe('true');
    await waitFor(() => expect(document.activeElement === fold).toBe(true));

    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(document.activeElement === screen.getByRole('button', { name: 'Show 00:00–09:00' })).toBe(true)
    );
  });
});
