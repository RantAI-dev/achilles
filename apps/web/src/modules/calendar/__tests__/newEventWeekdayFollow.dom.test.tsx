// A new event's weekly day follows the form's date (as in Google Calendar) until the person picks
// or clears a weekday themselves; a picked set then stays and the parser message guides them.
// Editing a series keeps its own rule (seriesRuleEdit.ts). December 2026: the 14th is a Monday.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { tick } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { choose, demoDesk, openEdit, pickDate, weekday, type Desk } from './seriesRuleEdit.harness';

const timed = (date: string, rrule: string) => ({
  startLocal: `${date}T10:00:00`,
  timeZone: 'UTC',
  durationMinutes: 60,
  rrule,
});

afterEach(async () => {
  cleanup();
  await tick(10);
});

async function openNewEvent(desk: Desk) {
  await desk.user.click(await screen.findByRole('button', { name: 'New Event' }));
  await screen.findByLabelText('Title');
  await screen.findByRole('combobox', { name: 'Repeat' });
}

function pressedDays(): string[] {
  return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].filter((d) => weekday(d).getAttribute('aria-pressed') === 'true');
}

function previewRows(): string[] {
  const list = document.querySelector<HTMLElement>('[aria-label="Upcoming occurrences"]');
  expect(list).not.toBeNull();
  return [...list!.querySelectorAll('li')].map((li) => li.textContent ?? '');
}

const FIRST_NOT_IN_RULE = 'The first occurrence must fall on one of the repeat days.';
const scheduleButton = () => screen.getByRole('button', { name: 'Schedule Event' }) as HTMLButtonElement;

describe("a new event's weekly day follows the form's date until a weekday is picked", () => {
  it('a date chosen before Weekly follows into the chips, and the save repeats on that day', async () => {
    const desk = await demoDesk();
    await desk.mount('2026-12-14');
    await openNewEvent(desk);
    await pickDate(desk, 'Event date', /December 16th/);
    await choose(desk, 'Repeat', 'Weekly');

    expect(pressedDays()).toEqual(['Wed']);
    expectAbsent(screen.queryByText(FIRST_NOT_IN_RULE));
    expect(previewRows()[0]).toBe('Wed, Dec 16 · 10:00');

    await desk.user.type(screen.getByLabelText('Title'), 'Wednesday review');
    await desk.user.click(scheduleButton());
    await waitFor(() => expectAbsent(document.querySelector('[role="dialog"]')));
    const post = desk.sent.find((s) => s.method === 'POST' && s.path === '/v1/calendar/events');
    expect(post?.body).toMatchObject({ rrule: 'FREQ=WEEKLY;BYDAY=WE;COUNT=10' });
  });

  it('a date changed after Weekly follows, twice', async () => {
    const desk = await demoDesk();
    await desk.mount('2026-12-14');
    await openNewEvent(desk);
    await desk.user.type(screen.getByLabelText('Title'), 'Follow the date');
    await choose(desk, 'Repeat', 'Weekly');
    expect(pressedDays()).toEqual(['Mon']);

    await pickDate(desk, 'Event date', /December 16th/);
    expect(pressedDays()).toEqual(['Wed']);
    await pickDate(desk, 'Event date', /December 18th/);
    expect(pressedDays()).toEqual(['Fri']);
    expectAbsent(screen.queryByText(FIRST_NOT_IN_RULE));
    expect(previewRows()[0]).toBe('Fri, Dec 18 · 10:00');
    expect(scheduleButton().disabled).toBe(false);
  });

  it('a weekday the person picked stays when the date moves, and the message guides', async () => {
    const desk = await demoDesk();
    await desk.mount('2026-12-14');
    await openNewEvent(desk);
    await desk.user.type(screen.getByLabelText('Title'), 'Mon and Wed');
    await choose(desk, 'Repeat', 'Weekly');
    await desk.user.click(weekday('Wed'));
    expect(pressedDays()).toEqual(['Mon', 'Wed']);

    await pickDate(desk, 'Event date', /December 18th/);
    expect(pressedDays()).toEqual(['Mon', 'Wed']);
    expect(screen.getByText(FIRST_NOT_IN_RULE)).toBeTruthy();
    expect(scheduleButton().disabled).toBe(true);

    await desk.user.click(weekday('Fri'));
    expect(pressedDays()).toEqual(['Mon', 'Wed', 'Fri']);
    expectAbsent(screen.queryByText(FIRST_NOT_IN_RULE));
    expect(previewRows()[0]).toBe('Fri, Dec 18 · 10:00');
  });

  it('switching the frequency away and back keeps the pick', async () => {
    const desk = await demoDesk();
    await desk.mount('2026-12-14');
    await openNewEvent(desk);
    await choose(desk, 'Repeat', 'Weekly');
    await desk.user.click(weekday('Wed'));
    await choose(desk, 'Repeat', 'Daily');
    await choose(desk, 'Repeat', 'Weekly');
    expect(pressedDays()).toEqual(['Mon', 'Wed']);
  });

  it('a pick in one event does not hold back the next event', async () => {
    const desk = await demoDesk();
    await desk.mount('2026-12-14');
    await openNewEvent(desk);
    await choose(desk, 'Repeat', 'Weekly');
    await desk.user.click(weekday('Wed'));
    expect(pressedDays()).toEqual(['Mon', 'Wed']);
    await desk.user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(document.querySelector('[role="dialog"]') === null).toBe(true));

    await openNewEvent(desk);
    await choose(desk, 'Repeat', 'Weekly');
    await pickDate(desk, 'Event date', /December 18th/);
    expect(pressedDays()).toEqual(['Fri']);
  });

  it('an all-day event follows the date the same way', async () => {
    const desk = await demoDesk();
    await desk.mount('2026-12-14');
    await openNewEvent(desk);
    await desk.user.click(screen.getByRole('switch', { name: 'All-day event' }));
    await choose(desk, 'Repeat', 'Weekly');
    expect(pressedDays()).toEqual(['Mon']);

    await pickDate(desk, 'Start date', /December 16th/);
    expect(pressedDays()).toEqual(['Wed']);
    expectAbsent(screen.queryByText(FIRST_NOT_IN_RULE));
    expect(previewRows()[0]).toBe('Wed, Dec 16');
  });

  it('editing a series keeps its own rule: the chips re-base untouched and hold a pick', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=6'));
    await desk.mount('2026-12-14');
    await openEdit(desk);
    expect(pressedDays()).toEqual(['Mon']);

    await pickDate(desk, 'Event date', /December 16th/);
    expect(pressedDays()).toEqual(['Wed']);

    await desk.user.click(weekday('Mon'));
    await pickDate(desk, 'Event date', /December 18th/);
    expect(pressedDays()).toEqual(['Mon', 'Fri']);
  });
});
