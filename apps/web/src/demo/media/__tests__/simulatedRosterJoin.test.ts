import { describe, expect, it } from 'bun:test';
import usersFixture from '../../fixtures/users.json';
import { directConversationBetween } from '../../callPeerPersonas';
import { DemoStore } from '../../store';
import { createDemoFetchWithStore } from '../../transport';
import { createStoreRosterSource } from '../rosterSource';
import { createSimulatedAdapter } from '../simulatedSession';

const ALEX = usersFixture.find((u) => u.name === 'Alex Morgan')!.id;
const JORDAN = usersFixture.find((u) => u.name === 'Jordan Lee')!.id;
const ELENA = usersFixture.find((u) => u.name === 'Elena Rossi')!.id;

const JSON_HEADERS = { 'content-type': 'application/json' };

/** Alex rings Jordan (or the given callee) in their direct conversation; the stage opens on Alex's side. */
async function openStageFor(callee: string) {
  const store = new DemoStore();
  const demo = createDemoFetchWithStore(store);
  const conversationId = directConversationBetween(store, ALEX, callee)!.id;
  const res = await demo('/v1/calls', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ conversationId, mediaKind: 'audio', clientId: crypto.randomUUID() }),
  });
  const call = (await res.json()) as { id: string; meetingId: string };
  const adapter = createSimulatedAdapter(createStoreRosterSource(store));
  const session = await adapter.connect({
    serverUrl: 'demo://stage',
    token: 'demo-token',
    identity: ALEX,
    userId: ALEX,
    meetingId: call.meetingId,
    micOn: false,
    cameraOn: false,
  });
  return { demo, call, session };
}

function onStage(session: { getSnapshot(): { participants: Array<{ userId: string }> } }): string[] {
  return session.getSnapshot().participants.map((p) => p.userId);
}

describe('simulated stage roster', () => {
  it('shows a callee who answers after the stage connected', async () => {
    const { demo, call, session } = await openStageFor(JORDAN);
    expect(onStage(session)).toEqual([ALEX]);

    demo.setActingUser(JORDAN);
    const res = await demo(`/v1/calls/${call.id}/accept`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ clientId: crypto.randomUUID() }),
    });
    expect(res.status).toBe(200);

    expect(onStage(session).sort()).toEqual([ALEX, JORDAN].sort());
    session.leave();
  });

  it('leaves a callee who declines off the stage', async () => {
    const { demo, call, session } = await openStageFor(ELENA);

    demo.setActingUser(ELENA);
    await demo(`/v1/calls/${call.id}/decline`, { method: 'POST' });

    expect(onStage(session)).toEqual([ALEX]);
    session.leave();
  });
});
