import { afterEach, describe, expect, it, jest } from 'bun:test';
import { DemoStore } from '../../store';
import { createFixtureRosterSource, createStoreRosterSource } from '../rosterSource';
import { createSimulatedAdapter } from '../simulatedSession';

const MEETING_ID = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01';
const ALEX_ID = '94bcde57-5863-5a56-8dac-48bc39c90cef';
const JORDAN_ID = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e';

describe('createSimulatedAdapter', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('populates local and remote invitees from the roster source and handles local toggles', async () => {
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

    const snap = session.getSnapshot();
    expect(snap.connection).toBe('connected');
    expect(roster.isConnected(MEETING_ID, ALEX_ID)).toBe(true);
    expect(snap.participants.some((p) => p.isLocal && p.userId === ALEX_ID && p.micOn)).toBe(true);
    expect(snap.participants.some((p) => !p.isLocal && p.userId === JORDAN_ID)).toBe(true);

    await session.setHandRaised(true);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.handRaised).toBe(true);

    await session.sendReaction('🎉');
    expect(session.getSnapshot().reactions).toHaveLength(1);
    expect(session.getSnapshot().reactions[0].reaction).toBe('🎉');

    await session.leave();
    expect(roster.isConnected(MEETING_ID, ALEX_ID)).toBe(false);
    expect(session.getSnapshot().connection).toBe('disconnected');
    expect(session.getSnapshot().disconnectReason).toBe('left');
  });

  it('handles host mute, mute_all, kick and end through onHostAction', async () => {
    const roster = createFixtureRosterSource();
    const adapter = createSimulatedAdapter(roster);

    const s1 = await adapter.connect({
      serverUrl: 'demo://stage',
      token: 'demo-token',
      identity: ALEX_ID,
      userId: ALEX_ID,
      meetingId: MEETING_ID,
      micOn: true,
      cameraOn: false,
    });

    roster.emitHostAction(MEETING_ID, { kind: 'mute', userId: ALEX_ID });
    expect(s1.getSnapshot().mutedByHost).toBe(true);
    expect(s1.getSnapshot().participants.find((p) => p.isLocal)?.micOn).toBe(false);

    await s1.setMicrophone(true);
    expect(s1.getSnapshot().mutedByHost).toBe(false);
    expect(s1.getSnapshot().participants.find((p) => p.isLocal)?.micOn).toBe(true);

    roster.emitHostAction(MEETING_ID, { kind: 'mute_all' });
    expect(s1.getSnapshot().mutedByHost).toBe(true);
    expect(s1.getSnapshot().participants.every((p) => !p.micOn)).toBe(true);

    roster.emitHostAction(MEETING_ID, { kind: 'kick', userId: JORDAN_ID });
    expect(s1.getSnapshot().participants.some((p) => p.userId === JORDAN_ID)).toBe(false);

    roster.emitHostAction(MEETING_ID, { kind: 'kick', userId: ALEX_ID });
    expect(s1.getSnapshot().connection).toBe('disconnected');
    expect(s1.getSnapshot().disconnectReason).toBe('removed');
    expect(roster.isConnected(MEETING_ID, ALEX_ID)).toBe(false);

    const s2 = await adapter.connect({
      serverUrl: 'demo://stage',
      token: 'demo-token',
      identity: ALEX_ID,
      userId: ALEX_ID,
      meetingId: MEETING_ID,
      micOn: false,
      cameraOn: false,
    });

    roster.emitHostAction(MEETING_ID, { kind: 'end' });
    expect(s2.getSnapshot().connection).toBe('disconnected');
    expect(s2.getSnapshot().disconnectReason).toBe('room_closed');
  });

  it('toggles remote speaking on a timer and raises a remote hand once', async () => {
    jest.useFakeTimers();
    const roster = createFixtureRosterSource();
    const adapter = createSimulatedAdapter(roster);

    const session = await adapter.connect({
      serverUrl: 'demo://stage',
      token: 'demo-token',
      identity: ALEX_ID,
      userId: ALEX_ID,
      meetingId: MEETING_ID,
      micOn: false,
      cameraOn: false,
    });

    jest.advanceTimersByTime(1500);
    expect(session.getSnapshot().participants.some((p) => !p.isLocal && p.handRaised)).toBe(true);

    jest.advanceTimersByTime(1000);
    expect(session.getSnapshot().participants.some((p) => !p.isLocal && p.isSpeaking)).toBe(true);

    await session.leave();
  });

  it('reflects a recording that starts while getUserMedia is still pending', async () => {
    const roster = createFixtureRosterSource();
    let resolveVideo: (stream: MediaStream | null) => void = () => {};
    const pendingVideo = new Promise<MediaStream | null>((resolve) => {
      resolveVideo = resolve;
    });
    const originalNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { mediaDevices: { getUserMedia: () => pendingVideo } },
    });
    try {
      const adapter = createSimulatedAdapter(roster);
      const connectPromise = adapter.connect({
        serverUrl: 'demo://stage',
        token: 'demo-token',
        identity: ALEX_ID,
        userId: ALEX_ID,
        meetingId: MEETING_ID,
        micOn: true,
        cameraOn: true,
      });
      roster.setRecording(MEETING_ID, true);
      resolveVideo(null);
      const session = await connectPromise;
      expect(session.getSnapshot().isRecording).toBe(true);

      roster.setRecording(MEETING_ID, false);
      expect(session.getSnapshot().isRecording).toBe(false);
      await session.leave();
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: originalNavigator });
    }
  });

  it('reads the stage from the demo store and marks presence there, as LiveKit webhooks do', async () => {
    const store = new DemoStore();
    const adapter = createSimulatedAdapter(createStoreRosterSource(store));
    const session = await adapter.connect({
      serverUrl: 'demo://stage',
      token: 'demo-token',
      identity: ALEX_ID,
      userId: ALEX_ID,
      meetingId: MEETING_ID,
      micOn: true,
      cameraOn: false,
    });
    const meeting = store.meetings.meetings.get(MEETING_ID);
    const alex = meeting && store.meetings.findParticipant(meeting, ALEX_ID);
    expect(alex?.connectedAtMs).not.toBeNull();
    expect(session.getSnapshot().participants.some((p) => !p.isLocal && p.userId === JORDAN_ID)).toBe(true);

    store.meetings.emitHostAction(MEETING_ID, { kind: 'mute_all', hostId: ALEX_ID });
    const afterMuteAll = session.getSnapshot();
    expect(afterMuteAll.mutedByHost).toBe(false);
    expect(afterMuteAll.participants.find((p) => p.isLocal)?.micOn).toBe(true);
    expect(afterMuteAll.participants.filter((p) => !p.isLocal).every((p) => !p.micOn)).toBe(true);

    store.meetings.emitHostAction(MEETING_ID, { kind: 'mute', userId: ALEX_ID });
    expect(session.getSnapshot().mutedByHost).toBe(true);

    await session.leave();
    expect(alex?.connectedAtMs).toBeNull();
  });

  it('marks the simulated remote participants present in the demo store while the stage runs', async () => {
    const store = new DemoStore();
    const adapter = createSimulatedAdapter(createStoreRosterSource(store));
    const session = await adapter.connect({
      serverUrl: 'demo://stage',
      token: 'demo-token',
      identity: ALEX_ID,
      userId: ALEX_ID,
      meetingId: MEETING_ID,
      micOn: true,
      cameraOn: false,
    });
    const meeting = store.meetings.meetings.get(MEETING_ID)!;
    const remotes = session.getSnapshot().participants.filter((p) => !p.isLocal);
    expect(remotes.length).toBeGreaterThan(1);
    for (const remote of remotes) {
      expect(store.meetings.findParticipant(meeting, remote.userId)?.connectedAtMs).not.toBeNull();
    }

    store.meetings.emitHostAction(MEETING_ID, { kind: 'kick', userId: JORDAN_ID });
    expect(store.meetings.findParticipant(meeting, JORDAN_ID)?.connectedAtMs).toBeNull();

    await session.leave();
    for (const remote of remotes) {
      expect(store.meetings.findParticipant(meeting, remote.userId)?.connectedAtMs).toBeNull();
    }
  });

  it('suppresses mic and camera on unconsented recording and publishes normally when isRecordingConsented returns true', async () => {
    const roster = createFixtureRosterSource();
    roster.setRecording(MEETING_ID, true);
    let getUserMediaCalls = 0;
    const originalNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () => {
            getUserMediaCalls += 1;
            return null;
          },
        },
      },
    });
    try {
      const adapter = createSimulatedAdapter(roster);

      const unconsented = await adapter.connect({
        serverUrl: 'demo://stage',
        token: 'demo-token',
        identity: ALEX_ID,
        userId: ALEX_ID,
        meetingId: MEETING_ID,
        micOn: true,
        cameraOn: true,
        suppressAutoPublishIfRecording: true,
        isRecordingConsented: () => false,
      });
      expect(unconsented.getSnapshot().isRecording).toBe(true);
      expect(unconsented.getSnapshot().participants.find((p) => p.isLocal)).toMatchObject({
        micOn: false,
        cameraOn: false,
      });
      expect(getUserMediaCalls).toBe(0);
      await unconsented.leave();

      const consented = await adapter.connect({
        serverUrl: 'demo://stage',
        token: 'demo-token',
        identity: ALEX_ID,
        userId: ALEX_ID,
        meetingId: MEETING_ID,
        micOn: true,
        cameraOn: true,
        suppressAutoPublishIfRecording: true,
        isRecordingConsented: () => true,
      });
      expect(consented.getSnapshot().isRecording).toBe(true);
      expect(consented.getSnapshot().participants.find((p) => p.isLocal)).toMatchObject({
        micOn: true,
        cameraOn: true,
      });
      expect(getUserMediaCalls).toBe(1);
      await consented.leave();
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: originalNavigator });
    }
  });

  it('suppresses mic and camera and stops captured stream when unconsented recording starts while tryGetUserVideo is pending', async () => {
    const roster = createFixtureRosterSource();
    let resolveVideo: (stream: MediaStream | null) => void = () => {};
    const pendingVideo = new Promise<MediaStream | null>((resolve) => {
      resolveVideo = resolve;
    });
    let stoppedCount = 0;
    const fakeStream = {
      getTracks: () => [{ stop: () => { stoppedCount += 1; } }],
    } as unknown as MediaStream;
    const originalNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { mediaDevices: { getUserMedia: () => pendingVideo } },
    });
    try {
      const adapter = createSimulatedAdapter(roster);
      let consented = true;
      const connectPromise = adapter.connect({
        serverUrl: 'demo://stage',
        token: 'demo-token',
        identity: ALEX_ID,
        userId: ALEX_ID,
        meetingId: MEETING_ID,
        micOn: true,
        cameraOn: true,
        suppressAutoPublishIfRecording: true,
        isRecordingConsented: () => consented,
      });

      // Recording begins unconsented mid-connect while tryGetUserVideo() is still awaiting.
      consented = false;
      roster.setRecording(MEETING_ID, true);
      resolveVideo(fakeStream);

      const session = await connectPromise;
      expect(stoppedCount).toBe(1);
      expect(session.getSnapshot().isRecording).toBe(true);
      expect(session.getSnapshot().participants.find((p) => p.isLocal)).toMatchObject({
        micOn: false,
        cameraOn: false,
      });
      await session.leave();
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: originalNavigator });
    }
  });
});
