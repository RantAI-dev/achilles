import { describe, expect, it } from 'bun:test';
import usersFixture from '../../fixtures/users.json';
import { directConversationBetween } from '../../callPeerPersonas';
import { DemoStore } from '../../store';
import { createDemoFetchWithStore } from '../../transport';
import { createFixtureRosterSource, createStoreRosterSource } from '../rosterSource';
import { createSimulatedAdapter } from '../simulatedSession';

const MEETING_ID = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01';
const ALEX_ID = '94bcde57-5863-5a56-8dac-48bc39c90cef';
const JORDAN_ID = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e';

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
  return { demo, store, call, session };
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

  it('keeps a kicked participant off the stage across roster changes', async () => {
    const roster = createFixtureRosterSource();
    const adapter = createSimulatedAdapter(roster);
    const session = await adapter.connect({
      serverUrl: 'demo://stage',
      token: 'demo-token',
      identity: ALEX_ID,
      userId: ALEX_ID,
      meetingId: MEETING_ID,
      micOn: true,
      cameraOn: false,
    });
    expect(onStage(session)).toContain(JORDAN_ID);

    roster.emitHostAction(MEETING_ID, { kind: 'kick', userId: JORDAN_ID });
    expect(onStage(session)).not.toContain(JORDAN_ID);

    roster.emitRosterChange(MEETING_ID);
    expect(onStage(session)).not.toContain(JORDAN_ID);
    session.leave();
  });

  it('shows a kicked participant again once the host admits them again', async () => {
    const { demo, store, call, session } = await openStageFor(JORDAN);
    demo.setActingUser(JORDAN);
    await demo(`/v1/calls/${call.id}/accept`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ clientId: crypto.randomUUID() }),
    });
    const meeting = store.meetings.meetings.get(call.meetingId)!;
    const jordanRow = store.meetings.findParticipant(meeting, JORDAN)!;

    // The demo kick route rejects the participant, then tells the stage.
    jordanRow.admissionState = 'rejected';
    store.meetings.emitHostAction(call.meetingId, { kind: 'kick', userId: JORDAN });
    store.meetings.emitRosterChange(call.meetingId);
    expect(onStage(session)).toEqual([ALEX]);

    jordanRow.admissionState = 'admitted';
    store.meetings.emitRosterChange(call.meetingId);
    expect(onStage(session).sort()).toEqual([ALEX, JORDAN].sort());
    session.leave();
  });

  it('removes a participant who leaves the call on a roster change', async () => {
    const { demo, store, call, session } = await openStageFor(JORDAN);
    demo.setActingUser(JORDAN);
    await demo(`/v1/calls/${call.id}/accept`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ clientId: crypto.randomUUID() }),
    });
    expect(onStage(session)).toContain(JORDAN);

    // Jordan leaves: their admission is revoked, which emits a roster change.
    const meeting = store.meetings.meetings.get(call.meetingId)!;
    const jordanRow = store.meetings.findParticipant(meeting, JORDAN)!;
    jordanRow.admissionState = 'rejected';
    store.meetings.emitRosterChange(call.meetingId);

    expect(onStage(session)).not.toContain(JORDAN);
    expect(onStage(session)).toContain(ALEX);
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
