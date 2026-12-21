import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { tick } from '../../../auth/__tests__/fakeServer';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { expectAbsent } from '../../../test/expectAbsent';
import { PERSON, mountCalendar, ready, resetCalendarStore } from './calendarFocus.harness';

const CHIP = "Showing Chris Morgan's calendar";

beforeEach(() => resetCalendarStore('2026-12-07'));

afterEach(async () => {
  cleanup();
  await tick(10);
});

function freeBusyCalls(calls: { method: string; path: string; body: unknown }[]) {
  return calls.filter((c) => c.method === 'POST' && c.path === '/v1/calendar/free-busy');
}

describe('viewed user chip', () => {
  it('shows the viewed person and clears the view', async () => {
    const user = userEvent.setup();
    act(() => useCalendarUiStore.getState().viewUserCalendar(PERSON));
    mountCalendar();
    await ready();

    expect(await screen.findByText(CHIP, {}, { timeout: 4000 })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Clear' }));

    expect(useCalendarUiStore.getState().viewedUserId).toBeNull();
    expectAbsent(screen.queryByText(CHIP));
  });

  it('is absent when no person is being viewed', async () => {
    mountCalendar();
    await ready();
    await tick(20);
    expectAbsent(screen.queryByText(/Showing .* calendar/));
  });
});

describe('viewed user overlay', () => {
  it('asks free/busy for the viewed person, who is not a teammate', async () => {
    const { calls } = mountCalendar();
    await ready();
    await tick(20);
    expect(freeBusyCalls(calls)).toHaveLength(0);

    act(() => useCalendarUiStore.getState().viewUserCalendar(PERSON));

    await waitFor(() => {
      const body = freeBusyCalls(calls).at(-1)?.body as { userIds?: string[] } | undefined;
      expect(body?.userIds).toContain(PERSON);
    });
  });

  it('switches a month view to week when a person is opened', async () => {
    useCalendarUiStore.setState({ viewMode: 'month' });
    act(() => useCalendarUiStore.getState().viewUserCalendar(PERSON));
    mountCalendar();
    await ready();

    await waitFor(() => expect(useCalendarUiStore.getState().viewMode).toBe('week'));
    expect(await screen.findByText(CHIP, {}, { timeout: 4000 })).toBeTruthy();
  });
});
