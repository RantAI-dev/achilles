// Through the demo door: an instant meeting that ran and ended today still reaches the meetings
// list Home reads, and stays in the header count after it ends. The list returns ended meetings to
// the people who were in them; nothing has to be live for the count to include them.
import { describe, expect, it } from 'bun:test';
import { DemoStore } from '../../../demo/store';
import { createDemoFetchWithStore } from '../../../demo/transport';
import { calendarNowInZone } from '../../calendar/calendarNow';
import { homeMeetingsTodayCount, type HomeMeetingRow } from '../homeMeetingCount';

const TZ = 'America/Los_Angeles';

interface Person {
  userId: string;
  cookie: string;
}

function setup() {
  const store = new DemoStore();
  const demoFetch = createDemoFetchWithStore(store);
  const fixtures = store.contractFixtures();
  let orgIdPromise: Promise<string> | null = null;
  const orgId = () => (orgIdPromise ??= fixtures.createOrg('Home Zone Org'));

  async function person(): Promise<Person> {
    const { userId } = await fixtures.createUser({ orgId: await orgId() });
    const token = `session-${userId}`;
    store.createSession(token, userId, await orgId());
    return { userId, cookie: `achilles_session=${token}` };
  }

  function call(who: Person, method: string, path: string, body?: unknown): Promise<Response> {
    return demoFetch(path, {
      method,
      headers: { cookie: who.cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  return { call, person };
}

describe('an ended instant meeting of today on the demo door', () => {
  it('still reaches the meetings list and counts in Home after it ends', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();

    const created = await t.call(host, 'POST', '/v1/meetings', {
      title: 'Quick sync',
      kind: 'instant',
      participantIds: [peer.userId],
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/join`, {})).status).toBe(200);
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/end`, {})).status).toBe(200);

    const page = (await (await t.call(host, 'GET', '/v1/meetings')).json()) as { data: HomeMeetingRow[] };
    const ended = page.data.find((m) => m.id === id);
    expect(ended?.kind).toBe('instant');
    expect(ended?.status).toBe('ended');
    expect(ended?.startedAt).not.toBeNull();
    expect(ended?.endedAt).not.toBeNull();

    const todayIso = calendarNowInZone(Date.now(), TZ).dateIso;
    expect(homeMeetingsTodayCount([], page.data, todayIso, TZ)).toBe(1);
  });
});
