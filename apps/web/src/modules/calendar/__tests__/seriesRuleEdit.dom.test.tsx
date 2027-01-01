// Changing the repeat rule of an existing series in the event form, end to end on the demo handlers:
// what the form opens with, what each scope sends, and the rows the calendar lists afterwards.
// December 2026: the 7th is a Monday. Written before the change.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { tick } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { choose, demoDesk, openEdit, pickDate, saveFor, setNumber, TITLE, weekday } from './seriesRuleEdit.harness';

const at = (date: string, time = '10:00') => `${date}T${time}:00.000Z`;
const timed = (date: string, rrule: string, over: Record<string, unknown> = {}) => ({
  startLocal: `${date}T10:00:00`,
  timeZone: 'UTC',
  durationMinutes: 60,
  rrule,
  ...over,
});

// A date of the current year is written without its year, so these tests stay in December 2026.
beforeEach(() => {
  setSystemTime(new Date('2026-12-20T09:00:00.000Z'));
});

afterEach(async () => {
  setSystemTime();
  cleanup();
  await tick(10);
});

describe('the form opens with the stored rule', () => {
  it('an occurrence that is not the first shows the weekdays, the interval and the count', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH;COUNT=6'));
    await desk.mount('2026-12-07');
    await openEdit(desk, 1);

    expect(screen.getByRole('combobox', { name: 'Repeat' }).textContent).toContain('Weekly');
    expect((screen.getByLabelText('Every') as HTMLInputElement).value).toBe('2');
    expect(weekday('Mon').getAttribute('aria-pressed')).toBe('true');
    expect(weekday('Thu').getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByLabelText('Occurrences') as HTMLInputElement).value).toBe('6');
  });

  it('an exception row has no repeat control', async () => {
    const desk = await demoDesk();
    const master = await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=4'));
    const renamed = await desk.call('PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this', instanceStart: at('2026-12-07'), startLocal: '2026-12-08T10:00:00', timeZone: 'UTC', durationMinutes: 60,
    });
    expect(renamed.status).toBe(200);
    await desk.mount('2026-12-07');
    await desk.user.click((await screen.findAllByText(TITLE))[0]);
    await desk.user.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByLabelText('Title');
    expectAbsent(screen.queryByRole('combobox', { name: 'Repeat' }));
  });

  it('a title-only save sends no rule', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6'));
    await desk.mount('2026-12-07');
    await openEdit(desk, 1);
    await desk.user.type(screen.getByLabelText('Title'), ' 2027');
    const { patch } = await saveFor(desk, 'all');
    expect(patch).not.toHaveProperty('rrule');
    expect(patch.startLocal).toBe('2026-12-07T10:00:00');
  });

});

describe('a changed rule saves what the dialog lists', () => {
  it('"This event" is not offered', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=6'));
    await desk.mount('2026-12-14');
    await openEdit(desk);
    await setNumber(desk, 'Every', 2);
    await desk.user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('button', { name: /All events/ })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /This event/ }));
  });

  it('weekly on Monday changed to Wednesday, all events: the series starts on its first Wednesday', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=3'));
    await desk.mount('2026-12-14');
    await openEdit(desk);
    await desk.user.click(weekday('Wed'));
    await desk.user.click(weekday('Mon'));
    const { dates, total } = await saveFor(desk, 'all');
    expect(dates).toEqual(['Wed, Dec 9 · 10:00', 'Wed, Dec 16 · 10:00', 'Wed, Dec 23 · 10:00']);
    expect(total).toBe('3 in total');
    expect(await desk.starts()).toEqual([at('2026-12-09'), at('2026-12-16'), at('2026-12-23')]);
  });

  it('weekly on Monday changed to Wednesday on the third of five, this and following: two stay, three move', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=5'));
    await desk.mount('2026-12-21');
    await openEdit(desk);
    await desk.user.click(weekday('Wed'));
    await desk.user.click(weekday('Mon'));
    const { dates, total, patch } = await saveFor(desk, 'following');
    expect(dates).toEqual(['Wed, Dec 23 · 10:00', 'Wed, Dec 30 · 10:00', 'Wed, Jan 6 · 10:00']);
    expect(total).toBe('3 in total');
    expect(patch).toMatchObject({ instanceStart: at('2026-12-21'), startLocal: '2026-12-23T10:00:00', rrule: 'FREQ=WEEKLY;BYDAY=WE;COUNT=3' });
    expect(await desk.starts()).toEqual([at('2026-12-07'), at('2026-12-14'), at('2026-12-23'), at('2026-12-30'), at('2027-01-06')]);
  });

  it('a typed count is taken as typed, from the opened occurrence on', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=5'));
    await desk.mount('2026-12-21');
    await openEdit(desk);
    expect(screen.getByText('Counted from the first event of the series.')).toBeTruthy();
    await setNumber(desk, 'Occurrences', 2);
    expect(screen.getByText('For this and following events, counted from this event.')).toBeTruthy();
    const { total, patch } = await saveFor(desk, 'following');
    expect(total).toBe('2 in total');
    expect(patch.rrule).toBe('FREQ=WEEKLY;BYDAY=MO;COUNT=2');
    expect(await desk.starts()).toEqual([at('2026-12-07'), at('2026-12-14'), at('2026-12-21'), at('2026-12-28')]);
  });

  it('a series without an end gets an inclusive end date', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO'));
    await desk.mount('2026-12-14');
    await openEdit(desk);
    await choose(desk, 'Repeat ends', 'On a date');
    await pickDate(desk, 'Repeat end date', /December 28th/);
    const { total } = await saveFor(desk, 'all');
    expect(total).toBe('4 in total');
    expect(await desk.starts()).toEqual([at('2026-12-07'), at('2026-12-14'), at('2026-12-21'), at('2026-12-28')]);
  });

  it('weekly changed to monthly, all events: the series repeats on the day its own start has', async () => {
    const all = await demoDesk();
    await all.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=3'));
    await all.mount('2026-12-14');
    await openEdit(all);
    await choose(all, 'Repeat', 'Monthly');
    expect((await saveFor(all, 'all')).patch).toMatchObject({ startLocal: '2026-12-07T10:00:00', rrule: 'FREQ=MONTHLY;BYMONTHDAY=7;COUNT=3' });
    expect(await all.starts()).toEqual([at('2026-12-07'), at('2027-01-07'), at('2027-02-07')]);
  });

  it('weekly changed to monthly, this and following: the new series repeats on the opened day', async () => {
    const following = await demoDesk();
    await following.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=3'));
    await following.mount('2026-12-14');
    await openEdit(following);
    await choose(following, 'Repeat', 'Monthly');
    expect((await saveFor(following, 'following')).patch).toMatchObject({ startLocal: '2026-12-14T10:00:00', rrule: 'FREQ=MONTHLY;BYMONTHDAY=14;COUNT=2' });
    expect(await following.starts()).toEqual([at('2026-12-07'), at('2026-12-14'), at('2027-01-14')]);
  });

  it('an all-day series with an end date keeps that date when the interval changes', async () => {
    const desk = await demoDesk();
    await desk.create({ isAllDay: true, startOn: '2026-12-07', endOn: '2026-12-07', rrule: 'FREQ=DAILY;UNTIL=20261213' });
    await desk.mount('2026-12-07');
    await openEdit(desk, 2);
    await setNumber(desk, 'Every', 2);
    const { dates, total } = await saveFor(desk, 'following');
    expect(dates).toEqual(['Wed, Dec 9', 'Fri, Dec 11', 'Sun, Dec 13']);
    expect(total).toBe('3 in total');
    expect(await desk.starts()).toEqual(['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-11', '2026-12-13']);
  });

  it('a Los Angeles viewer changes the interval of a Jakarta series: days and end stay Jakarta days', async () => {
    const desk = await demoDesk();
    // Mondays 08:00 in Jakarta are Sundays 17:00 in Los Angeles; the end is Monday 4 January, included.
    await desk.create({ startLocal: '2026-12-07T08:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60, rrule: 'FREQ=WEEKLY;UNTIL=20270104T010000Z' });
    await desk.mount('2026-12-06', 'PST (GMT-8)');
    await openEdit(desk);
    expect(weekday('Mon').getAttribute('aria-pressed')).toBe('true');
    expect(weekday('Sun').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: 'Repeat end date' }).textContent).toContain('Jan 4, 2027');
    expect(screen.getByText('Days and end date are in Asia/Jakarta time.')).toBeTruthy();
    await setNumber(desk, 'Every', 2);
    const { patch } = await saveFor(desk, 'all');
    expect(patch).toMatchObject({ startLocal: '2026-12-07T08:00:00', timeZone: 'Asia/Jakarta' });
    expect(await desk.starts()).toEqual([at('2026-12-07', '01:00'), at('2026-12-21', '01:00'), at('2027-01-04', '01:00')]);
  });

  it('the full week grid opens a Jakarta series on its Monday for a Los Angeles viewer', async () => {
    const desk = await demoDesk();
    // Mondays 08:00 in Jakarta are Sundays 17:00 in Los Angeles; the end is Monday 4 January, included.
    await desk.create({ startLocal: '2026-12-07T08:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60, rrule: 'FREQ=WEEKLY;UNTIL=20270104T010000Z' });
    await desk.mount('2026-12-06', 'PST (GMT-8)', { full: true });
    await openEdit(desk);
    expect(weekday('Mon').getAttribute('aria-pressed')).toBe('true');
    expect(weekday('Sun').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: 'Repeat end date' }).textContent).toContain('Jan 4, 2027');
  });

  it('cancelled occurrences stay cancelled after "all events" changes the count', async () => {
    const desk = await demoDesk();
    const master = await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=6'));
    const cancelled = await desk.call('DELETE', `/v1/calendar/events/${master.id}?editScope=this&instanceStart=${at('2026-12-14')}`);
    expect(cancelled.ok).toBe(true);
    await desk.mount('2026-12-21');
    await openEdit(desk);
    await setNumber(desk, 'Occurrences', 4);
    await saveFor(desk, 'all');
    expect(await desk.starts()).toEqual([at('2026-12-07'), at('2026-12-21'), at('2026-12-28')]);
  });
});

describe('parts of the rule the control cannot show', () => {
  const cases = [
    ['the second Tuesday', '2026-12-08', 'FREQ=MONTHLY;BYDAY=2TU;COUNT=10', 'Repeats on the second Tuesday of the month.', 'FREQ=MONTHLY;BYDAY=2TU;COUNT=2', ['2026-12-08', '2027-01-12']],
    ['two month days', '2026-12-10', 'FREQ=MONTHLY;BYMONTHDAY=10,20;COUNT=10', 'Repeats on day 10 and 20 of the month.', 'FREQ=MONTHLY;BYMONTHDAY=10,20;COUNT=2', ['2026-12-10', '2026-12-20']],
    ['the last day', '2026-12-31', 'FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=10', 'Repeats on the last day of the month.', 'FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=2', ['2026-12-31', '2027-01-31']],
  ] as const;

  for (const [name, date, stored, sentence, sentRule, days] of cases) {
    it(`${name} survives a new count and is named in the form`, async () => {
      const desk = await demoDesk();
      await desk.create(timed(date, stored));
      await desk.mount(date);
      await openEdit(desk);
      expect(screen.getByText(sentence)).toBeTruthy();
      await setNumber(desk, 'Occurrences', 2);
      expect((await saveFor(desk, 'all')).patch.rrule).toBe(sentRule);
      expect(await desk.starts()).toEqual(days.map((d) => at(d)));
    });
  }
});

describe('a moved date and a changed rule together', () => {
  const edits = {
    date: (desk: Awaited<ReturnType<typeof demoDesk>>) => pickDate(desk, 'Event date', /December 15th/),
    count: (desk: Awaited<ReturnType<typeof demoDesk>>) => setNumber(desk, 'Occurrences', 2),
  };
  for (const order of [['date', 'count'], ['count', 'date']] as const) {
    it(`${order.join(' first, then ')}: the weekday follows the date and the count is the typed one`, async () => {
      const desk = await demoDesk();
      await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=5'));
      await desk.mount('2026-12-14');
      await openEdit(desk);
      for (const step of order) await edits[step](desk);
      expect(weekday('Tue').getAttribute('aria-pressed')).toBe('true');
      expect(weekday('Mon').getAttribute('aria-pressed')).toBe('false');
      const { patch } = await saveFor(desk, 'following');
      expect(patch).toMatchObject({ startLocal: '2026-12-15T10:00:00', rrule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=2' });
      expect(await desk.starts()).toEqual([at('2026-12-07'), at('2026-12-15'), at('2026-12-22')]);
    });
  }
});

describe('weekday edits over a moved date', () => {
  it('MO,TH with Wednesday added and Thursday moved to Friday sends MO,WE,FR when the date moves first', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6'));
    await desk.mount('2026-12-07');
    await openEdit(desk, 1);
    await pickDate(desk, 'Event date', /December 11th/);
    await desk.user.click(weekday('Wed'));
    const { patch } = await saveFor(desk, 'following');
    expect(patch).toMatchObject({ startLocal: '2026-12-11T10:00:00', rrule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=5' });
  });

  it('MO,TH with Wednesday added and Thursday moved to Friday sends MO,WE,FR when the weekday is picked first', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6'));
    await desk.mount('2026-12-07');
    await openEdit(desk, 1);
    await desk.user.click(weekday('Wed'));
    await pickDate(desk, 'Event date', /December 11th/);
    const { patch } = await saveFor(desk, 'following');
    expect(patch).toMatchObject({ startLocal: '2026-12-11T10:00:00', rrule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=5' });
  });

  it('after the date moves from Monday to Tuesday, picking Monday instead of Tuesday keeps Monday', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=5'));
    await desk.mount('2026-12-14');
    await openEdit(desk);
    await pickDate(desk, 'Event date', /December 15th/);
    await desk.user.click(weekday('Mon'));
    await desk.user.click(weekday('Tue'));
    expect(weekday('Mon').getAttribute('aria-pressed')).toBe('true');
    expect(weekday('Tue').getAttribute('aria-pressed')).toBe('false');
    const { patch } = await saveFor(desk, 'following');
    expect(patch).toMatchObject({ startLocal: '2026-12-21T10:00:00', rrule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=4' });
  });

  it('removing the opened day and moving onto a kept one starts "all" on the series own Monday', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6'));
    await desk.mount('2026-12-07');
    await openEdit(desk, 1);
    await desk.user.click(weekday('Thu'));
    await pickDate(desk, 'Event date', /December 14th/);
    const { patch } = await saveFor(desk, 'all');
    expect(patch).toMatchObject({ startLocal: '2026-12-07T10:00:00', rrule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=6' });
  });

  it('a picked Tuesday and the Monday beside it both stay when the date moves onto that Tuesday', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=6'));
    await desk.mount('2026-12-14');
    await openEdit(desk);
    await desk.user.click(weekday('Tue'));
    await pickDate(desk, 'Event date', /December 15th/);
    expect(weekday('Mon').getAttribute('aria-pressed')).toBe('true');
    expect(weekday('Tue').getAttribute('aria-pressed')).toBe('true');
    const { patch } = await saveFor(desk, 'following');
    expect(patch).toMatchObject({ startLocal: '2026-12-15T10:00:00', rrule: 'FREQ=WEEKLY;BYDAY=MO,TU;COUNT=5' });
  });

  it('a weekday the user cleared does not come back on the new date', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=6'));
    await desk.mount('2026-12-14');
    await openEdit(desk);
    await desk.user.click(weekday('Wed'));
    await desk.user.click(weekday('Mon'));
    await pickDate(desk, 'Event date', /December 15th/);
    expect(weekday('Tue').getAttribute('aria-pressed')).toBe('false');
    const { patch } = await saveFor(desk, 'following');
    expect(patch).toMatchObject({ startLocal: '2026-12-16T10:00:00', rrule: 'FREQ=WEEKLY;BYDAY=WE;COUNT=5' });
  });

  for (const [when, between] of [['between', true], ['before', false]] as const) {
    it(`Thursday picked ${when} two date moves gives the same days`, async () => {
      const desk = await demoDesk();
      await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=6'));
      await desk.mount('2026-12-14');
      await openEdit(desk);
      await desk.user.click(weekday('Tue'));
      if (!between) await desk.user.click(weekday('Thu'));
      await pickDate(desk, 'Event date', /December 15th/);
      if (between) await desk.user.click(weekday('Thu'));
      await pickDate(desk, 'Event date', /December 16th/);
      const { patch } = await saveFor(desk, 'following');
      expect(patch).toMatchObject({ startLocal: '2026-12-16T10:00:00', rrule: 'FREQ=WEEKLY;BYDAY=TU,WE,TH;COUNT=5' });
    });
  }

  it('clearing the moved day after a pick keeps the day that was there', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=6'));
    await desk.mount('2026-12-14');
    await openEdit(desk);
    await desk.user.click(weekday('Tue'));
    await pickDate(desk, 'Event date', /December 15th/);
    await desk.user.click(weekday('Tue'));
    expect(weekday('Mon').getAttribute('aria-pressed')).toBe('true');
    expect(weekday('Tue').getAttribute('aria-pressed')).toBe('false');
    const { patch } = await saveFor(desk, 'following');
    expect(patch).toMatchObject({ startLocal: '2026-12-21T10:00:00', rrule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=5' });
  });

  it('a daily series moved to Tuesday and made weekly repeats on Tuesday', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=DAILY;COUNT=20'));
    await desk.mount('2026-12-14');
    await openEdit(desk);
    await pickDate(desk, 'Event date', /December 15th/);
    await choose(desk, 'Repeat', 'Weekly');
    expect(weekday('Tue').getAttribute('aria-pressed')).toBe('true');
    const { patch } = await saveFor(desk, 'following');
    expect(patch).toMatchObject({ startLocal: '2026-12-15T10:00:00', rrule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=13' });
  });

  it('trying Weekly and going back to Monthly leaves the rule untouched', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=MONTHLY;BYMONTHDAY=7;COUNT=4'));
    await desk.mount('2026-12-07');
    await openEdit(desk);
    await choose(desk, 'Repeat', 'Weekly');
    await desk.user.click(weekday('Fri'));
    await choose(desk, 'Repeat', 'Monthly');
    await desk.user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('button', { name: /This event/ })).toBeTruthy();
  });
});

describe('while the series itself has not loaded', () => {
  it('while the series has not loaded, a changed rule cannot be saved for "this and following"', async () => {
    const desk = await demoDesk();
    const master = await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=10'));
    desk.hold = `/v1/calendar/events/${master.id}`;
    await desk.mount('2026-12-28');
    await desk.user.click((await screen.findAllByText(TITLE))[0]);
    await desk.user.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByRole('combobox', { name: 'Repeat' });
    await setNumber(desk, 'Every', 2);
    await desk.user.click(screen.getByRole('button', { name: 'Save' }));
    const following = (await screen.findByRole('button', { name: /This and following events/ })) as HTMLButtonElement;
    expect(following.disabled).toBe(true);
    expect(following.textContent?.includes('Loading the series…')).toBe(true);
  });

  it('while the series has not loaded, a new title can still be saved for "this and following"', async () => {
    const desk = await demoDesk();
    const master = await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=10'));
    desk.hold = `/v1/calendar/events/${master.id}`;
    await desk.mount('2026-12-28');
    await desk.user.click((await screen.findAllByText(TITLE))[0]);
    await desk.user.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByRole('combobox', { name: 'Repeat' });
    await desk.user.type(screen.getByLabelText('Title'), ' 2027');
    await desk.user.click(screen.getByRole('button', { name: 'Save' }));
    const following = (await screen.findByRole('button', { name: /This and following events/ })) as HTMLButtonElement;
    expect(following.disabled).toBe(false);
    expect(following.textContent?.includes('Loading the series…')).toBe(false);
  });

  it('the room check asks about the changed rule, not the stored one', async () => {
    const desk = await demoDesk();
    const rooms = (await (await desk.call('GET', '/v1/calendar/rooms')).json()) as { data: { id: string }[] };
    const master = await desk.create({ ...timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=10'), roomId: rooms.data[0].id });
    desk.hold = `/v1/calendar/events/${master.id}`;
    await desk.mount('2026-12-28');
    await desk.user.click((await screen.findAllByText(TITLE))[0]);
    await desk.user.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByRole('combobox', { name: 'Repeat' });
    const checks = () => desk.sent.filter((s) => s.path === '/v1/calendar/rooms/availability');
    const before = checks().length;
    await desk.user.click(weekday('Wed'));
    await waitFor(() => expect(checks().slice(before).some((s) => String(s.body?.rrule).includes('BYDAY=MO,WE'))).toBe(true));
    const asked = checks().slice(before).at(-1)!.body!;
    expect(asked.rrule).toContain('BYDAY=MO,WE');
    expect(asked.editScope).toBe('following');
  });
});

describe('the Ends choice', () => {
  it('from a count to Never and back gives the count that was there', async () => {
    const desk = await demoDesk();
    await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=6'));
    await desk.mount('2026-12-07');
    await openEdit(desk);
    await choose(desk, 'Repeat ends', 'Never');
    await choose(desk, 'Repeat ends', 'After a number of occurrences');
    expect((screen.getByLabelText('Occurrences') as HTMLInputElement).value).toBe('6');
  });
});

describe('a room that is taken on a later date', () => {
  for (const scope of ['All events', 'This and following events']) {
    it(`an unchanged rule: the clash stays listed after "${scope}" is refused`, async () => {
      const desk = await demoDesk();
      const rooms = (await (await desk.call('GET', '/v1/calendar/rooms')).json()) as { data: { id: string }[] };
      const taken = await desk.call('POST', '/v1/calendar/events', {
        title: 'Supplier call', startLocal: '2026-12-28T10:00:00', timeZone: 'UTC', durationMinutes: 60, roomId: rooms.data[0].id,
      });
      expect(taken.status).toBe(201);
      await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=6'));
      await desk.mount('2026-12-14');
      await openEdit(desk);
      await choose(desk, 'Calendar layer', 'Meeting Rooms');
      await screen.findByText(/Room conflicts:.*Dec 28/);
      const checks = () => desk.sent.filter((s) => s.path === '/v1/calendar/rooms/availability');
      const before = checks().length;
      await desk.user.click(screen.getByRole('button', { name: 'Save' }));
      await desk.user.click(await screen.findByRole('button', { name: new RegExp(scope) }));
      await screen.findByText(/already booked/);
      await waitFor(() => expect(checks().length).toBeGreaterThan(before));
      const asked = checks().slice(before).at(-1)!.body!;
      expect(asked.rrule).toBe(scope === 'All events' ? 'FREQ=WEEKLY;BYDAY=MO;COUNT=6' : 'FREQ=WEEKLY;BYDAY=MO;COUNT=5');
      expect(screen.getByText(/Room conflicts:.*Dec 28/)).toBeTruthy();
    });
  }

  it('a move only "This event" can make is checked on its own date', async () => {
    const desk = await demoDesk();
    const rooms = (await (await desk.call('GET', '/v1/calendar/rooms')).json()) as { data: { id: string }[] };
    const taken = await desk.call('POST', '/v1/calendar/events', {
      title: 'Supplier call', startLocal: '2026-12-15T10:00:00', timeZone: 'UTC', durationMinutes: 60, roomId: rooms.data[0].id,
    });
    expect(taken.status).toBe(201);
    // The second Monday of the month cannot move to a Tuesday as a series.
    await desk.create({ ...timed('2026-12-14', 'FREQ=MONTHLY;BYDAY=2MO;COUNT=6'), roomId: rooms.data[0].id });
    await desk.mount('2026-12-14');
    await openEdit(desk);
    await pickDate(desk, 'Event date', /December 15th/);
    await screen.findByText(/Room conflicts:.*Dec 15/);
    expectAbsent(screen.queryByText(/Could not check room availability/));
    const asked = desk.sent.filter((s) => s.path === '/v1/calendar/rooms/availability').at(-1)!.body!;
    expect(asked.rrule ?? null).toBeNull();
  });

  it('a refused "this and following" lists the clash before the series has loaded', async () => {
    const desk = await demoDesk();
    const rooms = (await (await desk.call('GET', '/v1/calendar/rooms')).json()) as { data: { id: string }[] };
    const taken = await desk.call('POST', '/v1/calendar/events', {
      title: 'Supplier call', startLocal: '2026-12-28T10:00:00', timeZone: 'UTC', durationMinutes: 60, roomId: rooms.data[0].id,
    });
    expect(taken.status).toBe(201);
    const rrule = 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270111T100000Z';
    const master = await desk.create(timed('2026-12-07', rrule));
    desk.hold = `/v1/calendar/events/${master.id}`;
    await desk.mount('2026-12-14');
    await desk.user.click((await screen.findAllByText(TITLE))[0]);
    await desk.user.click(await screen.findByRole('button', { name: 'Edit' }));
    await choose(desk, 'Calendar layer', 'Meeting Rooms');
    const checks = () => desk.sent.filter((s) => s.path === '/v1/calendar/rooms/availability');
    await waitFor(() => expect(checks().length).toBeGreaterThan(0));
    const before = checks().length;
    await desk.user.click(screen.getByRole('button', { name: 'Save' }));
    await desk.user.click(await screen.findByRole('button', { name: /This and following events/ }));
    await screen.findByText(/already booked/);
    await waitFor(() => expect(checks().length).toBeGreaterThan(before));
    expect(checks().slice(before).at(-1)!.body!.rrule).toBe(rrule);
    expect(screen.getByText(/Room conflicts:.*Dec 28/)).toBeTruthy();
  });

  it('a moved time on "this and following": the clash after the 409 is at the new time, before the series has loaded', async () => {
    const desk = await demoDesk();
    const rooms = (await (await desk.call('GET', '/v1/calendar/rooms')).json()) as { data: { id: string }[] };
    const roomId = rooms.data[0].id;
    // Taken at the stored time on Dec 28 and at the moved time on Jan 4.
    for (const startLocal of ['2026-12-28T10:00:00', '2027-01-04T15:00:00']) {
      const taken = await desk.call('POST', '/v1/calendar/events', {
        title: 'Supplier call', startLocal, timeZone: 'UTC', durationMinutes: 60, roomId,
      });
      expect(taken.status).toBe(201);
    }
    const master = await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=6'));
    desk.hold = `/v1/calendar/events/${master.id}`;
    await desk.mount('2026-12-14');
    await desk.user.click((await screen.findAllByText(TITLE))[0]);
    await desk.user.click(await screen.findByRole('button', { name: 'Edit' }));
    await choose(desk, 'Calendar layer', 'Meeting Rooms');
    await choose(desk, 'Start time', '15:00');
    const checks = () => desk.sent.filter((s) => s.path === '/v1/calendar/rooms/availability');
    await desk.user.click(screen.getByRole('button', { name: 'Save' }));
    await desk.user.click(await screen.findByRole('button', { name: /This and following events/ }));
    await screen.findByText(/already booked/);
    await waitFor(() => expect(checks().at(-1)!.body).toMatchObject({
      editScope: 'following', instanceStart: at('2026-12-14'), startLocal: '2026-12-14T15:00:00',
      durationMinutes: 60, rrule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=6',
    }));
    expect(screen.getByText(/Room conflicts:.*Jan 4/)).toBeTruthy();
    expectAbsent(screen.queryByText(/Dec 28 · 10:00–11:00/));
  });

  it('a moved date: the check before save follows the new weekday, before the series has loaded', async () => {
    const desk = await demoDesk();
    const rooms = (await (await desk.call('GET', '/v1/calendar/rooms')).json()) as { data: { id: string }[] };
    const roomId = rooms.data[0].id;
    // Taken on the stored weekday (Mon Dec 28) and on the new weekday (Tue Dec 29).
    for (const startLocal of ['2026-12-28T10:00:00', '2026-12-29T10:00:00']) {
      const taken = await desk.call('POST', '/v1/calendar/events', {
        title: 'Supplier call', startLocal, timeZone: 'UTC', durationMinutes: 60, roomId,
      });
      expect(taken.status).toBe(201);
    }
    const master = await desk.create(timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=6'));
    desk.hold = `/v1/calendar/events/${master.id}`;
    await desk.mount('2026-12-14');
    await desk.user.click((await screen.findAllByText(TITLE))[0]);
    await desk.user.click(await screen.findByRole('button', { name: 'Edit' }));
    await choose(desk, 'Calendar layer', 'Meeting Rooms');
    await pickDate(desk, 'Event date', /December 15th/);
    await screen.findByText(/Room conflicts:.*Dec 29/);
    expectAbsent(screen.queryByText(/Dec 28 · 10:00–11:00/));
    const asked = desk.sent.filter((s) => s.path === '/v1/calendar/rooms/availability').at(-1)!.body!;
    expect(asked).toMatchObject({ startLocal: '2026-12-15T10:00:00', rrule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=6' });
  });

  it('a rule that a room refuses is not sent to the room check', async () => {
    const desk = await demoDesk();
    const rooms = (await (await desk.call('GET', '/v1/calendar/rooms')).json()) as { data: { id: string }[] };
    await desk.create({ ...timed('2026-12-07', 'FREQ=WEEKLY;BYDAY=MO;COUNT=6'), roomId: rooms.data[0].id });
    await desk.mount('2026-12-14');
    await openEdit(desk);
    const checks = () => desk.sent.filter((s) => s.path === '/v1/calendar/rooms/availability');
    await waitFor(() => expect(checks().some((s) => s.body?.rrule === 'FREQ=WEEKLY;BYDAY=MO;COUNT=6')).toBe(true));
    const before = checks().length;
    await choose(desk, 'Repeat ends', 'Never');
    await waitFor(() => expect(checks().length).toBeGreaterThan(before));
    // Let any follow-up settle so an alert or an unexpected rrule request surfaces before the negative checks.
    await tick(50);
    expect(checks().slice(before).every((s) => !('rrule' in (s.body ?? {})))).toBe(true);
    expectAbsent(screen.queryByText(/Could not check room availability/));
  });
});
