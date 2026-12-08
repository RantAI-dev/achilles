// Demo reminder parity with the server (crates/achilles-calendar/src/reminders): all-day
// occurrences remind from midnight in the org default zone, and a reminder already past when
// the event is written still fires at once for the next unstarted occurrence.
import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { fireDueReminders, startReminderClock, stopReminderClock } from '../calendarReminders';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

async function login(fetch: Fetch, email: string): Promise<string> {
  const res = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'anything' }),
  });
  expect(res.status).toBe(200);
  const line = res.headers.getSetCookie().find((l) => l.startsWith('achilles_session='));
  return line!.split(';')[0];
}

async function createEvent(fetch: Fetch, cookie: string, body: Record<string, unknown>): Promise<{ id: string }> {
  const res = await fetch('/v1/calendar/events', {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

const ORG_ID = orgFixture.id;

describe('calendar reminders parity with the server', () => {
  test('single all-day events remind from midnight in the org default zone', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    // 2027-01-05 at midnight Asia/Jakarta is 2027-01-04T17:00:00.000Z.
    const event = await createEvent(fetch, alex, {
      title: 'Company retreat day',
      isAllDay: true,
      startOn: '2027-01-05',
      endOn: '2027-01-05',
      reminderMinutes: 10,
    });
    const due = Date.parse('2027-01-04T16:50:00.000Z');
    expect(fireDueReminders(store, ORG_ID, due - 1000)).toBe(0);
    expect(fireDueReminders(store, ORG_ID, due + 1000)).toBe(1);
    expect(fireDueReminders(store, ORG_ID, due + 2000)).toBe(0);
    expect(store.calendar.deliveredReminders.has(`${event.id}|single`)).toBe(true);
  });

  test('all-day series occurrences remind per occurrence', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    await createEvent(fetch, alex, {
      title: 'Weekly focus day',
      isAllDay: true,
      startOn: '2027-01-05',
      endOn: '2027-01-05',
      rrule: 'FREQ=WEEKLY;COUNT=2',
      reminderMinutes: 10,
    });
    // First occurrence: 2027-01-05 Jakarta midnight = 2027-01-04T17:00Z; second a week later.
    const dueFirst = Date.parse('2027-01-04T16:50:00.000Z');
    const dueSecond = Date.parse('2027-01-11T16:50:00.000Z');
    expect(fireDueReminders(store, ORG_ID, dueFirst - 1000)).toBe(0);
    expect(fireDueReminders(store, ORG_ID, dueFirst + 1000)).toBe(1);
    expect(fireDueReminders(store, ORG_ID, dueSecond + 1000)).toBe(1);
    expect(fireDueReminders(store, ORG_ID, dueSecond + 2000)).toBe(0);
  });

  test('a reminder already past when the event is written fires at once, an already-started occurrence does not', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const soonMs = Date.now() + 5 * 60_000;
    const soon = await createEvent(fetch, alex, {
      title: 'Weekly product sync',
      isAllDay: false,
      startLocal: new Date(soonMs).toISOString().slice(0, 19),
      timeZone: 'UTC',
      durationMinutes: 60,
      reminderMinutes: 10,
    });
    expect(fireDueReminders(store, ORG_ID, Date.now())).toBe(1);
    expect(store.calendar.deliveredReminders.has(`${soon.id}|single`)).toBe(true);

    const pastMs = Date.now() - 5 * 60_000;
    await createEvent(fetch, alex, {
      title: 'Already started sync',
      isAllDay: false,
      startLocal: new Date(pastMs).toISOString().slice(0, 19),
      timeZone: 'UTC',
      durationMinutes: 60,
      reminderMinutes: 10,
    });
    expect(fireDueReminders(store, ORG_ID, Date.now())).toBe(0);
  });

  test('startReminderClock delivers a due reminder on its timer without any request', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const soonMs = Date.now() + 5 * 60_000;
    const event = await createEvent(fetch, alex, {
      title: 'Weekly product sync timer',
      isAllDay: false,
      startLocal: new Date(soonMs).toISOString().slice(0, 19),
      timeZone: 'UTC',
      durationMinutes: 60,
      reminderMinutes: 10,
    });
    expect(store.calendar.deliveredReminders.has(`${event.id}|single`)).toBe(false);
    startReminderClock(store, 20);
    try {
      const deadline = Date.now() + 500;
      while (!store.calendar.deliveredReminders.has(`${event.id}|single`) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(store.calendar.deliveredReminders.has(`${event.id}|single`)).toBe(true);
    } finally {
      stopReminderClock(store);
    }
  });
});
