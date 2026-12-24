// A recording that ends while the media server still says "recording". The real LiveKit adapter runs
// over a fake room, so every toggle asks the consent check again, as in a browser.
import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { QueryObserver } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { tick } from '../../../api/__tests__/fakeSocket';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { advanceLivekitRun, createLivekitRunTracker, isRoomRecordingConsented } from '../state/recordingConsentRunTracker';
import { nextRecordingClockSeq, resetRecordingConsent } from '../state/recordingState';
import type { useMeetingSession } from '../state/useMeetingSession';
import { createHarness, makeActiveRec, makeMeeting, MEETING_ID, wsRec } from './recordingConsentHarness';

let recordingAtConnect = false;
let microphoneHold: Promise<void> | null = null;

class LocalParticipant {
  identity = 'user-1-id';
  isMicrophoneEnabled = false;
  isCameraEnabled = false;
  isScreenShareEnabled = false;
  async setMicrophoneEnabled(on: boolean) {
    if (on) await microphoneHold;
    this.isMicrophoneEnabled = on;
  }
  async setCameraEnabled(on: boolean) { this.isCameraEnabled = on; }
  async setScreenShareEnabled(on: boolean) { this.isScreenShareEnabled = on; }
  getTrackPublication() { return undefined; }
  async publishData() {}
}

class FakeRoom {
  static last: FakeRoom;
  state = 'disconnected';
  isRecording = recordingAtConnect;
  localParticipant = new LocalParticipant();
  remoteParticipants = new Map();
  activeSpeakers: unknown[] = [];
  private handlers = new Map<string, ((...args: unknown[]) => void)[]>();
  constructor() { FakeRoom.last = this; }
  on(event: string, fn: (...args: unknown[]) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
    return this;
  }
  emit(event: string, ...args: unknown[]) {
    for (const fn of this.handlers.get(event) ?? []) fn(...args);
  }
  async connect() { this.state = 'connected'; }
  async disconnect() { this.state = 'disconnected'; }
}

const realClient = { ...(await import('livekit-client')) };
afterAll(() => { mock.module('livekit-client', () => realClient); });
mock.module('livekit-client', () => ({
  Room: FakeRoom,
  RoomEvent: { RecordingStatusChanged: 'recordingStatusChanged', Disconnected: 'disconnected' },
  ConnectionState: { Connected: 'connected', Reconnecting: 'reconnecting', SignalReconnecting: 'signalReconnecting', Disconnected: 'disconnected', Connecting: 'connecting' },
  DisconnectReason: {},
  ParticipantKind: { EGRESS: 2 },
  Track: { Source: { Camera: 'camera', Microphone: 'microphone', ScreenShare: 'screen_share', ScreenShareAudio: 'screen_share_audio' } },
  AudioPresets: { musicStereo: {} },
}));
const { createLiveKitAdapter } = await import('../../../api/media/livekitSession');

const at = (minute: number) => `2026-12-14T10:0${minute + 1}:00.000Z`;
const settle = () => act(async () => { await tick(); await tick(); await tick(); });
const click = (name: string) => userEvent.setup().click(screen.getByRole('button', { name }));
const text = (id: string) => screen.getByTestId(id).textContent;

type State = ReturnType<typeof useMeetingSession>;

type Says = 'recording' | 'stopping' | 'next recording' | 'none';

async function room(atStart: Says, flagUp = true) {
  recordingAtConnect = flagUp;
  const answers = {
    recording: makeActiveRec('rec-1'),
    stopping: makeActiveRec('rec-1', 'stopping', at(1)),
    'next recording': makeActiveRec('rec-2', 'recording', at(4)),
    none: null,
  };
  const meetingWith = (says: Says) => makeMeeting({ activeRecording: answers[says] });
  let server = meetingWith(atStart);
  let state: State | null = null;
  const h = createHarness({
    meeting: server,
    adapter: createLiveKitAdapter(),
    onState: (s) => { state = s; },
    onJoin: () => ({ serverUrl: 'wss://lk', token: 't', identity: 'user-1-id', activeRecording: server.activeRecording }),
    onGetMeeting: () => server,
  });
  const fetch = () => h.qc.fetchQuery({ queryKey: meetingKeys.detail(0, MEETING_ID), queryFn: () => server, staleTime: 0 });
  await h.openSocket();
  await fetch();
  // The page reads the meeting through a query observer, so new data and the fetch stamp arrive in one batch.
  const observer = new QueryObserver<typeof server>(h.qc, { queryKey: meetingKeys.detail(0, MEETING_ID), queryFn: () => server, enabled: false });
  let shown = observer.getCurrentResult().data;
  const unsubscribe = observer.subscribe(({ data }) => {
    if (data && data !== shown) h.rerenderMeeting((shown = data));
  });

  const seen: string[] = [];
  const note = (step: string) => {
    const local = state!.snapshot?.participants.find((p) => p.isLocal);
    seen.push(`${step}: mic ${local?.micOn} cam ${local?.cameraOn} share ${local?.screenSharing} prompt ${state!.consentPrompt?.reason ?? 'none'}`);
  };
  return {
    h,
    seen,
    state: () => state!,
    serverSays: (says: Says) => { server = meetingWith(says); },
    poll: () => act(async () => { await fetch(); await tick(); }),
    async connected() {
      await waitFor(() => expect(state!.phase).toBe('connected'));
      await settle();
    },
    async answerAnyNotice() {
      if (!state!.consentPrompt) return;
      await click('Stay');
      await settle();
    },
    /** Camera off and on again, then a fresh screen share. */
    async use(when: string) {
      const before = state!.snapshot?.participants.find((p) => p.isLocal);
      if (!before?.micOn || !before.cameraOn) note(`${when}, before touching anything`);
      await act(async () => { await state!.session!.setCamera(false); await state!.session!.setCamera(true); });
      await act(async () => { await state!.session!.setScreenShare(false); await state!.session!.setScreenShare(true); });
      await settle();
      note(when);
    },
    note,
    async flagRises() {
      await act(async () => { FakeRoom.last.isRecording = true; FakeRoom.last.emit('recordingStatusChanged', true); await tick(); });
      await settle();
    },
    async flagFalls() {
      await act(async () => { FakeRoom.last.isRecording = false; FakeRoom.last.emit('recordingStatusChanged', false); await tick(); });
      await settle();
    },
    stop() { unsubscribe(); h.stop(); },
  };
}

const ok = (when: string) => `${when}: mic true cam true share true prompt none`;

type Room = Awaited<ReturnType<typeof room>>;

interface Ending {
  name: string;
  /** How the event tells the page. */
  tell: (r: Room) => Promise<void>;
  /** What the polls answer, in order, when no event arrives. */
  polls: Says[];
}

const changed = (status: 'stopping' | 'processing' | 'failed', minute: number) =>
  wsRec(`ev-${status}`, 'rec-1', status, at(minute), { endReason: status === 'failed' ? 'egress_lost' : null });

const ENDINGS: Ending[] = [
  {
    name: 'the host stops it',
    tell: async (r) => {
      r.serverSays('stopping');
      await r.h.receiveWs(changed('stopping', 1));
      r.serverSays('none');
      await r.h.receiveWs(changed('processing', 2));
    },
    polls: ['stopping', 'none'],
  },
  {
    name: 'it fails',
    tell: async (r) => {
      r.serverSays('none');
      await r.h.receiveWs(changed('failed', 2));
    },
    polls: ['none'],
  },
  {
    name: 'it is deleted',
    tell: async (r) => {
      r.serverSays('none');
      await r.h.receiveWs({ type: 'event', event: { id: 'ev-del', type: 'meeting.recording_deleted', data: { meetingId: MEETING_ID, recordingId: 'rec-1' } } });
    },
    polls: ['none'],
  },
];

async function learnByPoll(r: Room, ending: Ending) {
  for (const says of ending.polls) {
    r.serverSays(says);
    await r.poll();
    await settle();
  }
}

async function agreedAndInTheMeeting() {
  const r = await room('recording');
  await click('Join');
  await waitFor(() => expect(text('prompt-reason')).toBe('pre_join'));
  await click('Stay');
  await r.connected();
  return r;
}

async function joinAndAnswer(r: Room) {
  await click('Join');
  await waitFor(() => expect(r.state().phase === 'connected' || r.state().consentPrompt !== null).toBe(true));
  await r.answerAnyNotice();
  await r.connected();
  await r.answerAnyNotice();
}

async function useUpPollUseFallUse(r: Room) {
  await r.use('flag up');
  await r.poll();
  await settle();
  await r.use('flag up, after a poll');
  await r.flagFalls();
  await r.use('flag down');
  r.stop();
  return r.seen;
}

const USABLE = [ok('flag up'), ok('flag up, after a poll'), ok('flag down')];

describe('a recording ends while the media room still says recording', () => {
  beforeEach(() => { resetRecordingConsent(); });
  afterEach(() => { cleanup(); resetRecordingConsent(); });

  for (const ending of ENDINGS) {
    describe(ending.name, () => {
      it('in the meeting, told by the event', async () => {
        const r = await agreedAndInTheMeeting();
        await ending.tell(r);
        await settle();
        expect(await useUpPollUseFallUse(r)).toEqual(USABLE);
      });
      it('in the meeting, told only by the poll', async () => {
        const r = await agreedAndInTheMeeting();
        await learnByPoll(r, ending);
        expect(await useUpPollUseFallUse(r)).toEqual(USABLE);
      });
      it('joining afterwards, the page told by the event', async () => {
        const r = await room('recording');
        await ending.tell(r);
        await settle();
        await joinAndAnswer(r);
        await r.poll();
        await settle();
        expect(await useUpPollUseFallUse(r)).toEqual(USABLE);
      });
      it('joining afterwards, the page told only by the poll', async () => {
        const r = await room('recording');
        await learnByPoll(r, ending);
        await joinAndAnswer(r);
        await r.poll();
        await settle();
        expect(await useUpPollUseFallUse(r)).toEqual(USABLE);
      });
    });
  }

  it('joining afterwards, with no further poll', async () => {
    const r = await room('none');
    await joinAndAnswer(r);
    await r.use('flag up');
    r.stop();
    expect(r.seen).toEqual([ok('flag up')]);
  });

  it('joining afterwards, the answer arriving just after the connect', async () => {
    const r = await room('none');
    await click('Join');
    await r.connected();
    await r.poll();
    await settle();
    await r.answerAnyNotice();
    expect(await useUpPollUseFallUse(r)).toEqual(USABLE);
  });
});

describe('the media room says recording and the server never had one', () => {
  beforeEach(() => { resetRecordingConsent(); microphoneHold = null; });
  afterEach(() => { cleanup(); resetRecordingConsent(); microphoneHold = null; });

  it('keeps the devices usable when a poll lands while the microphone is published', async () => {
    const r = await room('none');
    await click('Join');
    await r.connected();
    let release = () => {};
    microphoneHold = new Promise((resolve) => { release = resolve; });
    await click('Stay');
    await r.poll();
    await act(async () => { release(); await tick(); });
    await settle();
    expect(await useUpPollUseFallUse(r)).toEqual(USABLE);
  });

  it('keeps the devices usable when the room flag rises just after the connect', async () => {
    const r = await room('none', false);
    await click('Join');
    await r.connected();
    await r.flagRises();
    await r.answerAnyNotice();
    await r.poll();
    await settle();
    expect(await useUpPollUseFallUse(r)).toEqual(USABLE);
  });
});

describe('an active recording the person has not agreed to', () => {
  beforeEach(() => { resetRecordingConsent(); });
  afterEach(() => { cleanup(); resetRecordingConsent(); });

  const blocked = async (r: Room) => {
    await act(async () => { await r.state().session!.setCamera(false); await r.state().session!.setCamera(true); });
    await act(async () => { await r.state().session!.setScreenShare(true); });
    await settle();
    const local = r.state().snapshot!.participants.find((p) => p.isLocal)!;
    return { camera: local.cameraOn, share: local.screenSharing, notice: r.state().consentPrompt?.recordingId };
  };

  it('publishes no camera or screen when it starts during the meeting', async () => {
    const r = await room('none', false);
    await click('Join');
    await r.connected();
    r.serverSays('recording');
    await r.flagRises();
    await r.h.receiveWs(wsRec('ev-1', 'rec-1', 'recording', at(1)));
    await settle();
    expect(await blocked(r)).toEqual({ camera: false, share: false, notice: 'rec-1' });
    r.stop();
  });

  for (const how of ['event', 'poll'] as const) {
    it(`publishes no camera or screen when the next one starts with the room still up, told by the ${how}`, async () => {
      const r = await agreedAndInTheMeeting();
      r.serverSays('none');
      await r.h.receiveWs(changed('processing', 2));
      await r.poll();
      await settle();
      r.serverSays('next recording');
      if (how === 'event') await r.h.receiveWs(wsRec('ev-9', 'rec-2', 'recording', at(4), { startedAt: at(4), sessionNumber: 2 }));
      else await r.poll();
      await settle();
      expect(await blocked(r)).toEqual({ camera: false, share: false, notice: 'rec-2' });
      r.stop();
    });
  }

  const cuts = [
    { seen: 'the cut itself', next: { reconnectEpoch: 0, connection: 'reconnecting' } },
    { seen: 'only the reconnect after it', next: { reconnectEpoch: 1, connection: 'connected' } },
  ] as const;
  for (const { seen, next } of cuts) {
    it(`publishes nothing on a meeting answer from before a cut in the connection, seeing ${seen}`, () => {
      const tracker = createLivekitRunTracker();
      advanceLivekitRun(tracker, { isRecording: true, reconnectEpoch: 0, connection: 'connected' });
      const answered = { atMs: Date.now(), seq: nextRecordingClockSeq(), fromFetchStart: true };
      const allowed = () =>
        isRoomRecordingConsented({
          meeting: makeMeeting(), meetingId: MEETING_ID, epoch: 0, roomIsRecording: true, detailFetched: answered, tracker,
        });
      expect(allowed()).toBe(true);
      advanceLivekitRun(tracker, { isRecording: true, ...next });
      expect(allowed()).toBe(false);
    });
  }
});
