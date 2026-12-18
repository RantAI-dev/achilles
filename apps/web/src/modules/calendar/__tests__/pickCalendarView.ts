import { screen } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';

/** Switches the Calendar view through the header's view menu. */
export async function pickCalendarView(user: UserEvent, label: 'Day' | 'Week' | 'Month' | 'Rooms') {
  await user.click(screen.getByRole('button', { name: /^View:/ }));
  await user.click(await screen.findByRole('menuitemradio', { name: new RegExp(`^${label}`) }));
}
