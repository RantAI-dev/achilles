// A series that ends on a date keeps that last day when its time or its all-day
// switch changes: no occurrence is lost and none is added. Judged by the rows after the save.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { tick } from '../../../auth/__tests__/fakeServer';
import type { TimezoneId } from '../../../lib/schedule';
import { choose, demoDesk, openEdit, pickDate, saveFor, setNumber, TITLE, type Desk } from './seriesRuleEdit.harness';

const JAKARTA: TimezoneId = 'WIB (GMT+7)';
const jakarta = (date: string, hour = 10) => ({ startLocal: `${date}T${hour}:00:00`, timeZone: 'Asia/Jakarta', durationMinutes: 60 });
const WEEKLY = 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T030000Z';
/** Mondays at the given UTC hour. */
const mondays = (hour: string, days = ['04', '11', '18', '25']) => days.map((d) => `2027-01-${d}T${hour}:00:00.000Z`);

async function open(desk: Desk, date: string, body: Record<string, unknown>, zone = JAKARTA) {
  await desk.create(body);
  await desk.mount(date, zone);
  await openEdit(desk);
}

afterEach(async () => {
  cleanup();
  await tick(10);
});

describe('a later time keeps the last day', () => {
  it('for all events', async () => {
    const desk = await demoDesk();
    await open(desk, '2027-01-11', { ...jakarta('2027-01-04'), rrule: WEEKLY });
    await choose(desk, 'Start time', '15:00');
    const { total } = await saveFor(desk, 'all');
    expect(total).toBe('4 in total');
    expect(await desk.starts()).toEqual(mondays('08'));
  });

  it('for this and following', async () => {
    const desk = await demoDesk();
    await open(desk, '2027-01-11', { ...jakarta('2027-01-04'), rrule: WEEKLY });
    await choose(desk, 'Start time', '15:00');
    const { total } = await saveFor(desk, 'following');
    expect(total).toBe('3 in total');
    expect(await desk.starts()).toEqual([...mondays('03', ['04']), ...mondays('08', ['11', '18', '25'])]);
  });

  it('together with a changed interval, and the form shows the same end date', async () => {
    const desk = await demoDesk();
    await open(desk, '2027-01-11', { ...jakarta('2027-01-04'), rrule: WEEKLY });
    await setNumber(desk, 'Every', 3);
    await choose(desk, 'Start time', '15:00');
    expect(screen.getByRole('button', { name: 'Repeat end date' }).textContent).toContain('Jan 25');
    const { total } = await saveFor(desk, 'all');
    expect(total).toBe('2 in total');
    expect(await desk.starts()).toEqual(mondays('08', ['04', '25']));
  });

  it('seen from Los Angeles, the last day stays the Jakarta day', async () => {
    const desk = await demoDesk();
    // Mon 10:00 in Jakarta is Sun 19:00 in Los Angeles.
    await open(desk, '2027-01-10', { ...jakarta('2027-01-04'), rrule: WEEKLY }, 'PST (GMT-8)');
    await choose(desk, 'Start time', '20:00');
    const { total } = await saveFor(desk, 'all');
    expect(total).toBe('4 in total');
    expect(await desk.starts()).toEqual(mondays('04'));
  });

  it('the room is asked for the last day too', async () => {
    const desk = await demoDesk();
    const rooms = (await (await desk.call('GET', '/v1/calendar/rooms')).json()) as { data: { id: string }[] };
    await open(desk, '2027-01-11', { ...jakarta('2027-01-04'), rrule: WEEKLY, roomId: rooms.data[0].id });
    await choose(desk, 'Start time', '15:00');
    await waitFor(() => expect(desk.sent.some((s) => s.path === '/v1/calendar/rooms/availability' && String(s.body?.rrule).includes('UNTIL=20270125T080000Z'))).toBe(true));
    const asked = desk.sent.filter((s) => s.path === '/v1/calendar/rooms/availability').at(-1)!.body!;
    expect(asked.rrule).toContain('UNTIL=20270125T080000Z');
  });
});

describe('an earlier time adds nothing', () => {
  it('a daily series whose stored end falls before its time of day', async () => {
    const desk = await demoDesk();
    // Ends 25 Jan 10:00, starts at 12:00: the last one is on 24 Jan.
    await open(desk, '2027-01-19', { ...jakarta('2027-01-18', 12), rrule: 'FREQ=DAILY;UNTIL=20270125T030000Z' });
    await choose(desk, 'Start time', '09:00');
    const { total } = await saveFor(desk, 'all');
    expect(total).toBe('7 in total');
    expect(await desk.starts()).toEqual(['18', '19', '20', '21', '22', '23', '24'].map((d) => `2027-01-${d}T02:00:00.000Z`));
  });
});

describe('the all-day switch keeps the last day', () => {
  for (const [scope, kept, total] of [
    ['all', ['2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25'], '4 in total'],
    ['following', ['2027-01-04T03:00:00.000Z', '2027-01-11', '2027-01-18', '2027-01-25'], '3 in total'],
  ] as const) {
    it(`timed to all-day, ${scope}`, async () => {
      const desk = await demoDesk();
      await open(desk, '2027-01-11', { ...jakarta('2027-01-04'), rrule: WEEKLY });
      await desk.user.click(screen.getByRole('switch', { name: /All-day/ }));
      const saved = await saveFor(desk, scope);
      expect(saved.total).toBe(total);
      expect(await desk.starts()).toEqual([...kept]);
    });
  }

  it('all-day to timed, all events', async () => {
    const desk = await demoDesk();
    await open(desk, '2027-01-11', { isAllDay: true, startOn: '2027-01-04', endOn: '2027-01-04', rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125' });
    await desk.user.click(screen.getByRole('switch', { name: /All-day/ }));
    await choose(desk, 'Start time', '10:00');
    const { total } = await saveFor(desk, 'all');
    expect(total).toBe('4 in total');
    expect(await desk.starts()).toEqual(mondays('03'));
  });
});

describe('a save that does not touch the time', () => {
  it('sends no rule and keeps the stored end', async () => {
    const desk = await demoDesk();
    const master = await desk.create({ ...jakarta('2027-01-04'), rrule: WEEKLY });
    await desk.mount('2027-01-11', JAKARTA);
    await openEdit(desk);
    await desk.user.type(screen.getByLabelText('Title'), ' 2027');
    const { patch } = await saveFor(desk, 'all');
    expect(patch).not.toHaveProperty('rrule');
    const after = (await (await desk.call('GET', `/v1/calendar/events/${master.id}`)).json()) as { rrule: string };
    expect(after.rrule).toBe(WEEKLY);
  });
});

describe('a time that crosses midnight only in the series zone', () => {
  const newYork = (startLocal: string) => ({ startLocal, timeZone: 'America/New_York', durationMinutes: 60 });
  // Sunday 21:00 in New York is Monday 09:00 in Jakarta, and Monday 15:00 in Jakarta is Monday 03:00 in New York.
  const SUNDAYS = { ...newYork('2027-01-03T21:00:00'), rrule: 'FREQ=WEEKLY;BYDAY=SU;UNTIL=20270125T020000Z' };

  it('later, weekly, all events: the last Monday stays', async () => {
    const desk = await demoDesk();
    await open(desk, '2027-01-11', SUNDAYS);
    await choose(desk, 'Start time', '15:00');
    const { total } = await saveFor(desk, 'all');
    expect(total).toBe('4 in total');
    expect(await desk.starts()).toEqual(mondays('08'));
  });

  it('later, weekly, this and following: the last Monday stays', async () => {
    const desk = await demoDesk();
    await open(desk, '2027-01-11', SUNDAYS);
    await choose(desk, 'Start time', '15:00');
    const { total } = await saveFor(desk, 'following');
    expect(total).toBe('3 in total');
    expect(await desk.starts()).toEqual([...mondays('02', ['04']), ...mondays('08', ['11', '18', '25'])]);
  });

  it('later, daily: no day is lost', async () => {
    const desk = await demoDesk();
    await open(desk, '2027-01-19', { ...newYork('2027-01-17T21:00:00'), rrule: 'FREQ=DAILY;UNTIL=20270125T020000Z' });
    await choose(desk, 'Start time', '15:00');
    const { total } = await saveFor(desk, 'all');
    expect(total).toBe('8 in total');
    expect((await desk.starts()).at(-1)).toBe('2027-01-25T08:00:00.000Z');
  });

  it('earlier, weekly: a Sunday end adds nothing', async () => {
    const desk = await demoDesk();
    // Mondays 03:00 in New York until Sunday 31 January: the last one is on the 25th.
    await open(desk, '2027-01-11', { ...newYork('2027-01-04T03:00:00'), rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270131T080000Z' });
    await choose(desk, 'Start time', '09:00');
    const { total } = await saveFor(desk, 'all');
    expect(total).toBe('4 in total');
    expect(await desk.starts()).toEqual(mondays('02'));
  });

  it('together with a changed interval', async () => {
    const desk = await demoDesk();
    await open(desk, '2027-01-11', SUNDAYS);
    await setNumber(desk, 'Every', 3);
    await choose(desk, 'Start time', '15:00');
    await saveFor(desk, 'all');
    expect(await desk.starts()).toEqual(mondays('08', ['04', '25']));
  });

  // 8000: measured 4.6 s under an 8-CPU-loop busy load, over bun's 5 s per-test default
  // (the calendar mounts its whole module twice, so the slowest tests sit near the cap there).
  for (const order of ['before Never', 'while Never', 'after On a date again'] as const) {
    it(`Ends to Never and back, the time changed ${order}, keeps the last Monday`, async () => {
      const desk = await demoDesk();
      await open(desk, '2027-01-11', SUNDAYS);
      const later = () => choose(desk, 'Start time', '15:00');
      if (order === 'before Never') await later();
      await choose(desk, 'Repeat ends', 'Never');
      if (order === 'while Never') await later();
      await choose(desk, 'Repeat ends', 'On a date');
      if (order === 'after On a date again') await later();
      expect(screen.getByRole('button', { name: 'Repeat end date' }).textContent).toContain('Jan 25');
      await saveFor(desk, 'all');
      expect(await desk.starts()).toEqual(mondays('08'));
    }, 8000);
  }

  it('an end date the user picked stays as picked when the time changes after', async () => {
    const desk = await demoDesk();
    await open(desk, '2027-01-11', SUNDAYS);
    await pickDate(desk, 'Repeat end date', /January 19th/);
    await choose(desk, 'Start time', '15:00');
    expect(screen.getByRole('button', { name: 'Repeat end date' }).textContent).toContain('Jan 19');
    await saveFor(desk, 'all');
    expect(await desk.starts()).toEqual(mondays('08', ['04', '11', '18']));
  });

  it('an occurrence that was moved into another zone on its own', async () => {
    const desk = await demoDesk();
    const master = await desk.create(SUNDAYS);
    const alone = await desk.call('PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this', instanceStart: '2027-01-11T02:00:00.000Z', ...jakarta('2027-01-11', 11),
    });
    expect(alone.status).toBe(200);
    await desk.mount('2027-01-11', JAKARTA);
    await desk.user.click((await screen.findAllByText(TITLE))[0]);
    await desk.user.click(await screen.findByRole('button', { name: 'Edit' }));
    await choose(desk, 'Start time', '16:00');
    await saveFor(desk, 'all');
    expect((await desk.starts()).at(-1)).toBe('2027-01-25T09:00:00.000Z');
  });

  it('to all-day: the days the viewer saw stay', async () => {
    const desk = await demoDesk();
    await open(desk, '2027-01-11', SUNDAYS);
    await desk.user.click(screen.getByRole('switch', { name: /All-day/ }));
    const { total } = await saveFor(desk, 'all');
    expect(total).toBe('4 in total');
    expect(await desk.starts()).toEqual(['2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25']);
  });

  it('a date the user moves keeps the end date', async () => {
    const desk = await demoDesk();
    await open(desk, '2027-01-19', { ...newYork('2027-01-17T21:00:00'), rrule: 'FREQ=DAILY;UNTIL=20270125T020000Z' });
    await pickDate(desk, 'Event date', /January 19th/);
    const { total } = await saveFor(desk, 'all');
    expect(total).toBe('7 in total');
    expect((await desk.starts()).at(-1)).toBe('2027-01-25T02:00:00.000Z');
  });
});

describe('an end picked again after another one', () => {
  it('the stored date comes back after Never', async () => {
    const desk = await demoDesk();
    await open(desk, '2027-01-11', { ...jakarta('2027-01-04'), rrule: WEEKLY });
    await pickDate(desk, 'Repeat end date', /January 19th/);
    await pickDate(desk, 'Repeat end date', /January 25th/);
    await choose(desk, 'Repeat ends', 'Never');
    await choose(desk, 'Repeat ends', 'On a date');
    expect(screen.getByRole('button', { name: 'Repeat end date' }).textContent).toContain('Jan 25');
  });

  it('the stored count comes back after Never', async () => {
    const desk = await demoDesk();
    await open(desk, '2027-01-11', { ...jakarta('2027-01-04'), rrule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=5' });
    await setNumber(desk, 'Occurrences', 6);
    await setNumber(desk, 'Occurrences', 5);
    await choose(desk, 'Repeat ends', 'Never');
    await choose(desk, 'Repeat ends', 'After a number of occurrences');
    expect((screen.getByLabelText('Occurrences') as HTMLInputElement).value).toBe('5');
  });
});
