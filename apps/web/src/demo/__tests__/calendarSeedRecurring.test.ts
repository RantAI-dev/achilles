// The fixture's recurring "Leadership weekly sync" on the demo transport: the seeded series
// expands in the window, and its one exception moves the 2026-12-21 occurrence to 13:00 Jakarta.
// The Rust seed-dev test (crates/achilles-server/tests/seed_dev_calendar_pg.rs) asserts the same rows.
import { describe, expect, test } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const WINDOW = 'fromAt=2026-12-07T00:00:00.000Z&toAt=2026-12-30T00:00:00.000Z';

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

describe('seeded recurring event on the demo transport', () => {
  test('the leadership weekly sync shows its Monday occurrences and the moved 12-21 occurrence', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);

    const res = await fetch(`/v1/calendar/events?${WINDOW}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { startAt: string; endAt: string; title: string }[];
    };
    const rows = body.data
      .filter((e) => e.title.startsWith('Leadership weekly sync'))
      .map((e) => ({ startAt: e.startAt, endAt: e.endAt, title: e.title }))
      .sort((a, b) => a.startAt.localeCompare(b.startAt));

    expect(rows).toEqual([
      {
        startAt: '2026-12-07T02:30:00.000Z',
        endAt: '2026-12-07T03:00:00.000Z',
        title: 'Leadership weekly sync',
      },
      {
        startAt: '2026-12-14T02:30:00.000Z',
        endAt: '2026-12-14T03:00:00.000Z',
        title: 'Leadership weekly sync',
      },
      {
        startAt: '2026-12-21T06:00:00.000Z',
        endAt: '2026-12-21T06:30:00.000Z',
        title: 'Leadership weekly sync (moved for the release review)',
      },
      {
        startAt: '2026-12-28T02:30:00.000Z',
        endAt: '2026-12-28T03:00:00.000Z',
        title: 'Leadership weekly sync',
      },
    ]);
  });
});
