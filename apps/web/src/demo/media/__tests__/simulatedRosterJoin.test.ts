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

  it('shows a kicked participant again once the host admits them again through the routes', async () => {
    const store = new DemoStore();
    const demo = createDemoFetchWithStore(store, { browserSession: true });
    const [meeting] = [...store.meetings.meetings.values()];
    demo.setActingUser(meeting.hostId);
    expect((await demo(`/v1/meetings/${meeting.id}/join`, { method: 'POST' })).status).toBe(200);
    const guestId = meeting.participants.find((p) => p.userId !== meeting.hostId)!.userId;
    store.meetings.findParticipant(meeting, guestId)!.admissionState = 'admitted';

    const session = await createSimulatedAdapter(createStoreRosterSource(store)).connect({
      serverUrl: 'demo://stage',
      token: 'demo-token',
      identity: meeting.hostId,
      userId: meeting.hostId,
      meetingId: meeting.id,
      micOn: false,
      cameraOn: false,
    });
    expect(onStage(session)).toContain(guestId);

    const path = `/v1/meetings/${meeting.id}/participants/${guestId}`;
    expect((await demo(`${path}/kick`, { method: 'POST' })).status).toBe(200);
    expect(onStage(session)).not.toContain(guestId);

    expect((await demo(`${path}/admit`, { method: 'POST' })).status).toBe(200);
    expect(onStage(session)).toContain(guestId);
    session.leave();
  });

  it('shows a lobby guest once the host turns the lobby off', async () => {
    const store = new DemoStore();
    const demo = createDemoFetchWithStore(store, { browserSession: true });
    const [meeting] = [...store.meetings.meetings.values()];
    demo.setActingUser(meeting.hostId);
    expect((await demo(`/v1/meetings/${meeting.id}/join`, { method: 'POST' })).status).toBe(200);
    meeting.isLobbyEnabled = true;
    const guestId = meeting.participants.find((p) => p.userId !== meeting.hostId)!.userId;
    store.meetings.findParticipant(meeting, guestId)!.admissionState = 'pending';

    const session = await createSimulatedAdapter(createStoreRosterSource(store)).connect({
      serverUrl: 'demo://stage',
      token: 'demo-token',
      identity: meeting.hostId,
      userId: meeting.hostId,
      meetingId: meeting.id,
      micOn: false,
      cameraOn: false,
    });
    expect(onStage(session)).not.toContain(guestId);

    const res = await demo(`/v1/meetings/${meeting.id}`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ isLobbyEnabled: false }),
    });
    expect(res.status).toBe(200);
    expect(onStage(session)).toContain(guestId);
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
    // Leaving the stage also clears the connected flag the stage set when Jordan joined it.
    expect(jordanRow.connectedAtMs).toBeNull();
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
