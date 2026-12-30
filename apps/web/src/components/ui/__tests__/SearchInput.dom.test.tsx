import { afterEach, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { SearchInput } from '../SearchInput';
import { TooltipProvider } from '../tooltip';

afterEach(cleanup);

function Host() {
  const [value, setValue] = useState('');
  return (
    <TooltipProvider>
      <SearchInput value={value} onChange={setValue} placeholder="Search people" />
    </TooltipProvider>
  );
}

it('keeps the focus in the field when the text is cleared, by mouse and by keyboard', async () => {
  const user = userEvent.setup();
  render(<Host />);
  const field = screen.getByLabelText('Search people') as HTMLInputElement;
  for (const clear of [
    () => user.click(screen.getByRole('button', { name: 'Clear search' })),
    async () => {
      await user.tab();
      await user.keyboard('{Enter}');
    },
  ]) {
    await user.type(field, 'jordan');
    await clear();
    expect(field.value).toBe('');
    expect(screen.queryByRole('button', { name: 'Clear search' }) === null).toBe(true);
    expect(document.activeElement === field).toBe(true);
  }
});
