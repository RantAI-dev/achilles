import { expectAbsent } from '../../../../test/expectAbsent';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';

type Scope = HTMLElement | Document;
const inScope = (scope: Scope) => within(scope instanceof Document ? scope.body : scope);

/** A property picker's accessible name: its label, then the value it shows ("Assignee: Alex Morgan"). */
export const propertyName = (label: string): RegExp => new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`);

/** Opens a work property's list and picks one option, as a person clicks it. */
export async function pickProperty(scope: Scope, label: string, option: string | RegExp): Promise<void> {
  fireEvent.click(inScope(scope).getByRole('combobox', { name: propertyName(label) }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
  await waitFor(() => expectAbsent(screen.queryByRole('listbox', { name: label })));
}

/** The options a work property offers, read from its open list; the list is closed again after. */
export async function propertyOptions(scope: Scope, label: string): Promise<string[]> {
  const trigger = inScope(scope).getByRole('combobox', { name: propertyName(label) });
  fireEvent.click(trigger);
  const list = await screen.findByRole('listbox', { name: label });
  const names = within(list).queryAllByRole('option').map((node) => node.textContent ?? '');
  fireEvent.click(trigger);
  await waitFor(() => expectAbsent(screen.queryByRole('listbox', { name: label })));
  return names;
}

/** The value a work property shows. */
export function propertyValue(scope: Scope, label: string): string {
  return inScope(scope).getByRole('combobox', { name: propertyName(label) }).textContent ?? '';
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Picks a day (YYYY-MM-DD) in a date property's calendar, paging months as needed. */
export async function pickDay(scope: Scope, label: string, iso: string): Promise<void> {
  const [year, month, day] = iso.split('-').map(Number);
  fireEvent.click(inScope(scope).getByRole('button', { name: propertyName(label) }));
  const target = `${MONTHS[month - 1]} ${year}`;
  for (let step = 0; step < 24; step += 1) {
    const grid = await screen.findByRole('grid');
    const shown = grid.getAttribute('aria-label') ?? '';
    if (shown === target) {
      const cell = [...grid.querySelectorAll<HTMLElement>('td:not([data-outside]) button')].find(
        (button) => button.textContent === String(day),
      );
      fireEvent.click(cell!);
      return;
    }
    const [name, shownYear] = shown.split(' ');
    const later = Number(shownYear) * 12 + MONTHS.indexOf(name) < year * 12 + month - 1;
    fireEvent.click(screen.getByRole('button', { name: later ? /next month/i : /previous month/i }));
  }
  throw new Error(`no ${target} in the ${label} calendar`);
}
