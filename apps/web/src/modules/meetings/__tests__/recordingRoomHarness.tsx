// The meeting page over the real media adapter and a fake media room, on fake timers. The test file
// replaces `livekit-client` with `fakeLivekitClient` before the first join, and sets `clock.advance`.
import { QueryObserver } from '@tanstack/react-query';
import { act, screen } from '@testing-library/react';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { ActiveRecordingResponse, WithActiveRecording } from '../../../api/clients/meetingRecordings';
import { ApiError } from '../../../api/errors';
import { createLiveKitAdapter } from '../../../api/media/livekitSession';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import type { useMeetingSession } from '../state/useMeetingSession';
import { besideCall, createHarness, makeActiveRec, makeMeeting, MEETING_ID, USER_ID, wsRec, type ConsentCall } from './recordingConsentHarness';

export const realLivekitClient = { ...(await import('livekit-client')) };
const { ConnectionState, RoomEvent, TrackEvent } = realLivekitClient;

export const clock = { advance: (_ms: number): void => {} };

let connectionCount = 0;

const FLAGS = { microphone: 'isMicrophoneEnabled', camera: 'isCameraEnabled', screen_share: 'isScreenShareEnabled' } as const;
type Source = keyof typeof FLAGS;

interface Medium { id: string; readyState: string; enabled: boolean; stop(): void }
const capture = (source: string): Medium => ({ id: source, readyState: 'live', enabled: true, stop() { this.readyState = 'ended'; } });

/** What carries one track to the others. It changes its track a moment after each call, in the order of the calls. */
class FakeSender {
  /** Every track it was given, with `null` for none. */
  readonly history: (string | null)[];
  /** How many more times the browser refuses to put a track on it, and whether it refuses to empty it. */
  refusals = 0;
  isStuck = false;
  private last: Promise<void> = Promise.resolve();
  constructor(public track: Medium | null) { this.history = [track?.id ?? null]; }
  replaceTrack(next: Medium | null): Promise<void> {
    this.last = this.last.catch(() => undefined).then(() => FakeRoom.senderReady).then(() => {
      if (next && this.refusals > 0) {
        this.refusals -= 1;
        throw new Error('InvalidModificationError');
      }
      if (!next && this.isStuck) throw new Error('InvalidStateError');
      this.track = next;
      this.history.push(next?.id ?? null);
    });
    return this.last;
  }
}

/** A local track as the kit keeps it (its LocalTrack.ts, 555 to 601): its sending can be stopped while the device stays on. */
class FakeTrack {
  isUpstreamPaused = false;
  isMuted = false;
  sender: FakeSender | undefined;
  readonly kind: string;
  mediaStreamTrack: Medium;
  private listeners = new Map<string, Set<() => void>>();
  /** The kit does one stop or start of a track at a time. */
  private lock: Promise<void> = Promise.resolve();
  constructor(readonly source: string) {
    this.kind = source === 'microphone' ? 'audio' : 'video';
    this.mediaStreamTrack = capture(source);
  }
  private inTurn(step: () => Promise<void>): Promise<void> { return (this.lock = this.lock.catch(() => undefined).then(step)); }
  pauseUpstream() {
    return this.inTurn(async () => {
      if (this.isUpstreamPaused || !this.sender) return;
      this.isUpstreamPaused = true;
      await this.sender.replaceTrack(null);
    });
  }
  resumeUpstream() {
    return this.inTurn(async () => {
      if (!this.isUpstreamPaused || !this.sender) return;
      this.isUpstreamPaused = false;
      this.emit(TrackEvent.UpstreamResumed);
      await this.sender.replaceTrack(this.mediaStreamTrack);
    });
  }
  stop() { this.mediaStreamTrack.stop(); }
  /** As in the kit: a camera stops while it is off, and is captured anew on the sender that it had. */
  async captureAgain() {
    const next = capture(this.source);
    await this.sender?.replaceTrack(next);
    this.mediaStreamTrack = next;
  }
  /** As in the kit: a microphone that is off keeps its capture, which is disabled. */
  async mute() { if (!this.isMuted) this.setTrackMuted(true); return this; }
  setTrackMuted(isMuted: boolean) {
    this.isMuted = isMuted;
    this.mediaStreamTrack.enabled = !isMuted;
    this.emit(isMuted ? TrackEvent.Muted : TrackEvent.Unmuted);
  }
  on(event: string, fn: () => void) { this.listeners.set(event, (this.listeners.get(event) ?? new Set()).add(fn)); return this; }
  off(event: string, fn: () => void) { this.listeners.get(event)?.delete(fn); return this; }
  private emit(event: string) { for (const fn of [...(this.listeners.get(event) ?? [])]) fn(); }
}

const NAMES = { microphone: 'mic', camera: 'camera', screen_share: 'share' } as const;

class FakeLocalParticipant {
  identity = 'user-1-id';
  sid = '';
  isMicrophoneEnabled = false;
  isCameraEnabled = false;
  isScreenShareEnabled = false;
  /** As in the kit: microphone and camera keep their track while they are off, a share gets a new one each time. */
  private tracks: Partial<Record<Source, FakeTrack>> = {};
  trackPublications = { values: () => Object.values(this.tracks).map((track) => ({ track })) };
  private senderListeners: ((sender: FakeSender, track: FakeTrack) => void)[] = [];
  constructor(private readonly room: FakeRoom) {}
  on(event: string, fn: (sender: FakeSender, track: FakeTrack) => void) {
    if (event === 'localSenderCreated') this.senderListeners.push(fn);
    return this;
  }
  /** As in the kit's LocalParticipant.ts, 967 to 971: the track has its sender before anyone hears of it. */
  private createSender(track: FakeTrack) {
    track.sender = new FakeSender(track.mediaStreamTrack);
    for (const fn of this.senderListeners) fn(track.sender, track);
  }
  /** As in the kit: a device that has no track yet goes out through `publish`, one that was muted only changes its state. */
  private async changed(source: Source, on: boolean) {
    if (on && !this.tracks[source]?.sender) return this.publishTrack(new FakeTrack(source));
    if (source === 'microphone') this.tracks[source]?.setTrackMuted(!on);
    this[FLAGS[source]] = on;
    this.room.emit(on ? RoomEvent.LocalTrackPublished : RoomEvent.LocalTrackUnpublished);
  }
  private off(source: Source) { if (this[FLAGS[source]]) FakeRoom.timesOff += 1; }
  async setMicrophoneEnabled(on: boolean) {
    if (on) await FakeRoom.micOn;
    else { this.off('microphone'); FakeRoom.micAskedOff += 1; if (FakeRoom.micOff) await FakeRoom.micOff; }
    await this.changed('microphone', on);
  }
  async setCameraEnabled(on: boolean) {
    await (on ? FakeRoom.cameraOn : FakeRoom.cameraOff);
    const camera = this.tracks.camera;
    if (!on) {
      this.off('camera');
      if (this.isCameraEnabled) camera?.stop();
    } else if (camera?.sender && !this.isCameraEnabled) await camera.captureAgain();
    await this.changed('camera', on);
  }
  /** The share that the server has not confirmed yet. Turned off, the kit waits for it. */
  private sharing: Promise<unknown> | null = null;
  async setScreenShareEnabled(on: boolean) {
    // As in the kit: a share that is still published is the answer, and the browser asks for no window.
    if (on && this.tracks.screen_share) return;
    if (on) return void (await (this.sharing = this.publishTrack(new FakeTrack('screen_share'))));
    this.off('screen_share');
    if (FakeRoom.shareOff) await FakeRoom.shareOff;
    await this.sharing;
    const share = this.tracks.screen_share;
    if (share) await this.unpublishTrack(share);
  }
  getTrackPublication() { return undefined; }
  async unpublishTrack(track: FakeTrack) {
    const source = track.source as Source;
    if (this.tracks[source] !== track) return;
    track.sender = undefined;
    delete this.tracks[source];
    this[FLAGS[source]] = false;
    this.room.emit(RoomEvent.LocalTrackUnpublished);
  }
  refuseToEmpty() { for (const track of Object.values(this.tracks)) if (track.sender) track.sender.isStuck = true; }
  refuseTracks(source: Source, times: number) { this.tracks[source]!.sender!.refusals = times; }
  private names(isIn: (source: Source) => boolean) {
    return (Object.keys(FLAGS) as Source[]).filter((source) => this[FLAGS[source]] && isIn(source)).map((source) => NAMES[source]).join(' ') || 'nothing';
  }
  live() { return this.names(() => true); }
  /** The devices that are on and whose track goes out. A disabled one is silent or black, and one that has ended too. */
  sending() { return this.names((source) => { const track = this.tracks[source]?.sender?.track; return Boolean(track?.enabled) && track?.readyState === 'live'; }); }
  /** Every track that the sender of a device was given on this connection, with `null` for none. */
  history(source: Source) { return [...(this.tracks[source]?.sender?.history ?? [])]; }
  async publishData() {}
  /** Where every track goes out. The media session puts its own question in front of it. */
  publish = async (track: FakeTrack): Promise<{ trackSid: string } | undefined> => {
    const source = track.source as Source;
    this.createSender(track);
    if (source === 'screen_share') {
      this.onItsWay = track;
      await FakeRoom.shareConfirmed;
      this.onItsWay = null;
    }
    this[FLAGS[source]] = true;
    this.tracks[source] = track;
    this.room.emit(RoomEvent.LocalTrackPublished);
    return { trackSid: source };
  };
  publishTrack = async (track: FakeTrack): Promise<void> => { await this.publish(track); };
  private onItsWay: FakeTrack | null = null;
  /** What the sender of a share carries that the server has not confirmed yet. */
  shareOnItsWay() { return this.onItsWay?.sender?.track?.id ?? null; }
  /** As in the kit: each device leaves the old connection and is published on the new one; a refused one stays off. */
  async republish() {
    const on = (Object.keys(FLAGS) as Source[]).filter((source) => this[FLAGS[source]]);
    for (const source of on) {
      this[FLAGS[source]] = false;
      this.tracks[source]!.sender = undefined;
      this.room.emit(RoomEvent.LocalTrackUnpublished);
    }
    await Promise.all(on.map((source) => this.publishTrack(this.tracks[source]!)));
  }
}

export class FakeRoom {
  static last: FakeRoom;
  static recordingAtConnect = false;
  /** Each holds back a device on its way off. A rejection fails the call and leaves the device on. */
  static cameraOff: Promise<void> | null = null;
  static micOff: Promise<void> | null = null;
  static shareOff: Promise<void> | null = null;
  /** Holds back the camera on its way on, as while the browser asks for permission. */
  static cameraOn: Promise<void> | null = null;
  static micOn: Promise<void> | null = null;
  /** Holds back every change of what a sender carries. */
  static senderReady: Promise<void> | null = null;
  /** Holds back the server's word that it has the track of a share. */
  static shareConfirmed: Promise<void> | null = null;
  /** How often a device was turned off since the page opened. */
  static timesOff = 0;
  /** How often the page asked for the microphone to go off, also when it was off. */
  static micAskedOff = 0;
  /** How often the page connected to the media room since it opened. */
  static connects = 0;
  /** What connecting to the media room waits for; a rejection refuses it. */
  static connecting: Promise<void> | null = null;
  /** What was live each time the media kit published the devices again, at the end of a restart. */
  static published: string[] = [];
  state: string = ConnectionState.Disconnected;
  isRecording = FakeRoom.recordingAtConnect;
  localParticipant = new FakeLocalParticipant(this);
  /** The offer names every track at once, so no track waits for the one before it. */
  engine = { pcManager: { publisher: { getLocalDescription: () => ({ sdp: Object.keys(FLAGS).join(' ') }) } } };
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
  to(state: string) {
    this.state = state;
    this.emit(RoomEvent.ConnectionStateChanged, state);
  }
  async connect() {
    FakeRoom.connects += 1;
    await FakeRoom.connecting;
    this.state = ConnectionState.Connected;
    this.localParticipant.sid = `PA_${++connectionCount}`;
  }
  async disconnect() { this.state = ConnectionState.Disconnected; }
}

export const fakeLivekitClient = () => ({ ...realLivekitClient, Room: FakeRoom });

// Captured before the fake timers: one turn of the event loop, with no time passing.
const turn = globalThis.setImmediate;
const flush = async () => {
  for (let i = 0; i < 12; i += 1) {
    await new Promise<void>((resolve) => { turn(() => resolve()); });
    clock.advance(0);
  }
};
export const settle = () => act(flush);

async function during<T>(work: () => Promise<T>): Promise<T> {
  let result!: T;
  await act(async () => {
    const running = work();
    await flush();
    result = await running;
  });
  return result;
}

const minute = (n: number) => `2026-12-14T10:${String(n).padStart(2, '0')}:00.000Z`;
export type ServerSays = ActiveRecordingResponse | null;
/** The same recording with both values true: its page leaves the devices on and offers to take the answer back. */
export const enforced = (says: ServerSays): ServerSays => says && { ...says, isConsentEnforced: true, isOptIn: true };
export const REC_1 = makeActiveRec('rec-1');
export const REC_2: ServerSays = { ...makeActiveRec('rec-2', 'recording', minute(20)), sessionNumber: 2, startedAt: minute(20) };

type State = ReturnType<typeof useMeetingSession>;
type Detail = WithActiveRecording<MeetingDetail>;

export async function openPage(atStart: ServerSays, roomIsRecording: boolean, holdAtStart?: boolean, kind: MeetingDetail['kind'] = 'instant') {
  FakeRoom.recordingAtConnect = roomIsRecording;
  FakeRoom.cameraOff = null;
  FakeRoom.micOff = null;
  FakeRoom.shareOff = null;
  FakeRoom.cameraOn = null;
  FakeRoom.micOn = null;
  FakeRoom.senderReady = null;
  FakeRoom.shareConfirmed = null;
  FakeRoom.timesOff = 0;
  FakeRoom.micAskedOff = 0;
  FakeRoom.connects = 0;
  FakeRoom.connecting = null;
  FakeRoom.published = [];
  // Left out unless a test sets it, as by a server that does not send it.
  let hold = holdAtStart;
  const holdField = () => ({ isDeviceHoldRequired: hold as boolean });
  let admission: MeetingDetail['participants'][number]['admissionState'] = 'admitted';
  const meetingWith = (says: ServerSays): Detail => {
    const meeting = makeMeeting({ activeRecording: says, kind });
    const participants = meeting.participants.map((p) => (p.userId === USER_ID ? { ...p, admissionState: admission } : p));
    return { ...meeting, participants, ...holdField() };
  };
  let server = meetingWith(atStart);
  let serverFails = false;
  let joinFails: boolean | string = false;
  let gate: Promise<void> | null = null;
  let joinGate: Promise<void> | null = null;
  let asked = 0;
  let patched: object = {};
  let state!: State;
  const storeAsSent = (call: ConsentCall): unknown => ({ ...call, decidedAt: minute(0) });
  let answerConsent = storeAsSent;
  let timesResumed = 0;
  let sendingAtNotice: string | null = null;
  const adapter = createLiveKitAdapter();
  const connect: typeof adapter.connect = async (options) => {
    const session = await adapter.connect(options);
    const resume = session.resumeSending!;
    session.resumeSending = (hold) => { timesResumed += 1; return resume(hold); };
    return session;
  };
  const h = createHarness({
    meeting: server,
    adapter: { ...adapter, connect },
    onState: (s) => {
      // The notice is drawn with this state, so it is not on the page yet.
      if (s.consentPrompt && !state?.consentPrompt) sendingAtNotice = FakeRoom.last?.localParticipant.sending() ?? null;
      state = s;
    },
    onConsent: (call) => answerConsent(call),
    onJoin: async () => {
      await joinGate;
      if (typeof joinFails === 'string') throw new ApiError({ status: 409, code: joinFails, message: 'refused' });
      if (joinFails) throw new Error('offline');
      return {
        serverUrl: 'wss://lk', roomName: 'room', token: 't', identity: 'user-1-id', expiresAt: minute(59),
        activeRecording: server.activeRecording ?? null, ...holdField(),
      };
    },
    onPatchMeeting: () => patched,
    onGetMeeting: async () => {
      asked += 1;
      const answer = server;
      const fails = serverFails;
      await gate;
      if (fails) throw new Error('offline');
      return answer;
    },
  });
  const queryKey = meetingKeys.detail(0, MEETING_ID);
  const fetchDetail = () => h.qc.fetchQuery({ queryKey, queryFn: async () => server, staleTime: 0 });
  await during(() => h.openSocket());
  if (besideCall.on) await h.joinOther();
  await during(fetchDetail);
  // The page reads the meeting through a query observer, so new data and the fetch stamp arrive in one batch.
  const observer = new QueryObserver<Detail>(h.qc, { queryKey, queryFn: async () => server, enabled: false });
  let shown = observer.getCurrentResult().data;
  let drawsLate = false;
  const draw = () => {
    const { data } = observer.getCurrentResult();
    if (!drawsLate && data && data !== shown) h.rerenderMeeting((shown = data));
  };
  const unsubscribe = observer.subscribe(draw);

  const room = () => FakeRoom.last;
  let liveAtReport: string | null = null;
  const page = {
    h,
    state: () => state,
    /** How often the page asked for the meeting by itself, without the poll. */
    asked: () => asked,
    serverSays(says: ServerSays) { server = meetingWith(says); },
    /** What the server answers from now on about holding the devices after a reconnect. */
    serverHolds(value: boolean) { hold = value; server = meetingWith(server.activeRecording ?? null); },
    /** Until the returned function is called the page draws the meeting that it had before. */
    drawsLate() {
      drawsLate = true;
      return async () => { await act(async () => { drawsLate = false; draw(); await flush(); }); };
    },
    serverFails(fails: boolean) { serverFails = fails; },
    /** With a code the server refuses the join; with true it does not answer. */
    joinFails(fails: boolean | string) { joinFails = fails; },
    /** What the server says about this person's place in the meeting; the page hears it with the next poll. */
    admission(next: typeof admission) { admission = next; server = meetingWith(server.activeRecording ?? null); },
    connects: () => FakeRoom.connects,
    /** How often the page asked its media session to send again. */
    timesResumed: () => timesResumed,
    /** Holds back the join answer, or the connection to the media room, until the returned function is called. */
    holdJoin(step: 'answer' | 'connection') {
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      if (step === 'answer') joinGate = held; else FakeRoom.connecting = held;
      return async () => { joinGate = null; FakeRoom.connecting = null; release(); await settle(); };
    },
    /** How the server answers a withdrawal from now on; without a function it stores it. */
    withdrawalAnswer(answer?: (call: ConsentCall) => unknown) {
      answerConsent = (call) => (call.decision === 'withdraw' && answer ? answer(call) : storeAsSent(call));
    },
    /** Holds back the answer to a withdrawal until the returned function is called. Without a function the server then stores it. */
    holdWithdrawal(answer?: (call: ConsentCall) => unknown) {
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      answerConsent = async (call) => {
        if (call.decision !== 'withdraw') return storeAsSent(call);
        await held;
        return answer ? answer(call) : storeAsSent(call);
      };
      return async () => { release(); await settle(); };
    },
    /** How the server answers a Stay from now on; without a function it stores it. */
    stayAnswer(answer?: (call: ConsentCall) => unknown) {
      answerConsent = (call) => (call.decision === 'stay' && answer ? answer(call) : storeAsSent(call));
    },
    /** What the page sent about its consent, with the revision of each. */
    sent: () => h.getConsentCalls().map((c) => `${c.decision}:${c.revision}`),
    async withdraw() {
      await act(async () => { state.consentControls.withdraw(); await flush(); });
    },
    /** Holds back the answers the page asks for, until the returned function is called. */
    holdAnswers() {
      let release = () => {};
      gate = new Promise((resolve) => { release = resolve; });
      return async () => { gate = null; release(); await settle(); };
    },
    poll: () => during(fetchDetail),
    /** A poll leaves now with the server's answer of now. It arrives when the returned function is called. */
    async pollLeaves() {
      const answer = server;
      let arrive = () => {};
      const held = new Promise<void>((resolve) => { arrive = resolve; });
      let fetching!: Promise<unknown>;
      await act(async () => {
        fetching = h.qc.fetchQuery({ queryKey, queryFn: async () => { await held; return answer; }, staleTime: 0 });
        await flush();
      });
      return () => during(async () => { arrive(); await fetching; });
    },
    /** An event on the live socket about the meeting itself. */
    async frame(frame: unknown) {
      await during(() => h.receiveWs(frame));
      await settle();
    },
    /**
     * The host changes the meeting, and the page takes in the server's answer to that change. `says` is what the answer
     * tells about the recording; `undefined` leaves the field out. The fetch that the page starts after it is not answered.
     */
    async hostChange(says: ServerSays | undefined) {
      const { activeRecording: _left, ...rest } = meetingWith(null);
      patched = says === undefined ? rest : meetingWith(says);
      await during(() => h.changeAsHost());
    },
    /** Some code puts a whole meeting into the page's copy by hand, with no question to the server. */
    async copyWritten(says: ServerSays) {
      await act(async () => { h.qc.setQueryData(queryKey, meetingWith(says)); await flush(); });
    },
    async event(id: string, status: Parameters<typeof wsRec>[2], at: number, isOptIn?: boolean | null, isConsentEnforced = isOptIn) {
      await during(() => h.receiveWs(wsRec(`ev-${id}-${status}-${at}-${isOptIn}-${isConsentEnforced}`, id, status, minute(at), {
        startedAt: id === 'rec-2' ? minute(20) : undefined, isConsentEnforced, isOptIn,
      })));
      await settle();
    },
    async pass(ms: number) {
      // In steps, so a timer set by the answer to an earlier one falls due as well.
      for (let left = ms; left > 0; left -= 1000) {
        await act(async () => { clock.advance(Math.min(left, 1000)); await flush(); });
      }
    },
    async join() {
      await during(() => state.join({ micOn: true, cameraOn: true }));
      await settle();
    },
    async stay() {
      await during(() => state.acceptConsent());
      await settle();
    },
    /** Stay, without waiting for the join that follows. */
    async pressStay() {
      await act(async () => { void state.acceptConsent(); await flush(); });
    },
    async leaveNotice() {
      await act(async () => {
        const leaving = state.declineConsent();
        await flush();
        // The media session waits a moment for its goodbye to go out.
        clock.advance(1000);
        await flush();
        await leaving;
      });
    },
    async leaveRoom() { await (await page.startLeaving())(); },
    /** The media session waits a moment for its goodbye to go out. The returned function lets that moment pass. */
    async startLeaving() {
      let leaving!: Promise<unknown>;
      await act(async () => { leaving = state.leave(); await flush(); });
      return () => act(async () => { clock.advance(1000); await flush(); await leaving; });
    },
    /** The media server ends the session; without a reason the media kit gave up reconnecting. */
    async ended(reason?: 'PARTICIPANT_REMOVED' | 'DUPLICATE_IDENTITY') {
      await act(async () => {
        room().state = ConnectionState.Disconnected;
        room().emit(RoomEvent.Disconnected, reason && realLivekitClient.DisconnectReason[reason]);
        await flush();
        clock.advance(1000);
        await flush();
      });
    },
    /** What the media room says about recording. Several values arrive in one go, before the page draws. */
    async flag(...ups: boolean[]) {
      await act(async () => {
        for (const up of ups) { room().isRecording = up; room().emit(RoomEvent.RecordingStatusChanged, up); }
        await flush();
      });
    },
    async cut(how: 'resume' | 'restart' = 'restart') {
      await act(async () => {
        room().to(how === 'resume' ? ConnectionState.SignalReconnecting : ConnectionState.Reconnecting);
        await flush();
      });
    },
    async back(opts: { recording: boolean; newConnection?: boolean }) {
      const session = state.session!;
      const epoch = session.getSnapshot().reconnectEpoch ?? 0;
      liveAtReport = null;
      const stop = session.subscribe(() => {
        if (liveAtReport === null && (session.getSnapshot().reconnectEpoch ?? 0) > epoch) liveAtReport = page.live();
      });
      await act(async () => {
        room().isRecording = opts.recording;
        if (opts.newConnection) room().localParticipant.sid = `PA_${++connectionCount}`;
        if (room().state === ConnectionState.Reconnecting) {
          const again = room().localParticipant.republish();
          await flush();
          // A refused track keeps the kit for a moment.
          clock.advance(50);
          await again;
          FakeRoom.published.push(room().localParticipant.live());
        }
        room().to(ConnectionState.Connected);
        room().emit(RoomEvent.Reconnected);
        await flush();
      });
      stop();
    },
    /** What the room carried when the media session reported the last reconnect. */
    liveAtReport: () => liveAtReport,
    turn: (device: 'mic' | 'camera' | 'share', on: boolean) =>
      during(async () => {
        const s = state.session!;
        await (device === 'mic' ? s.setMicrophone(on) : device === 'camera' ? s.setCamera(on) : s.setScreenShare(on));
      }),
    /** What the media room carries from this page. */
    live: () => room().localParticipant.live(),
    /** What of that goes out to the others. */
    sending: () => room().localParticipant.sending(),
    /** Presses the share button. The server confirms the share when the returned function is called. */
    async shareStarts() {
      let confirm = () => {};
      FakeRoom.shareConfirmed = new Promise((resolve) => { confirm = resolve; });
      await act(async () => { void state.session!.setScreenShare(true); await flush(); });
      return async () => { FakeRoom.shareConfirmed = null; confirm(); await settle(); };
    },
    shareOnItsWay: () => room().localParticipant.shareOnItsWay(),
    /** Every track that the sender of a device was given on this connection, with `null` for none. */
    history: (source: Source) => room().localParticipant.history(source),
    /** The browser refuses to take the tracks off the senders that the devices have now. */
    refuseToEmpty: () => { room().localParticipant.refuseToEmpty(); },
    /** The browser refuses to put a track on the sender that a device has now, that many times. */
    refuseTracks: (source: Source, times = Infinity) => { room().localParticipant.refuseTracks(source, times); },
    /** What went out to the others right before the last notice was drawn. */
    sendingAtNotice: () => sendingAtNotice,
    notice: () => (state.consentPrompt ? (state.consentPrompt.recordingId ?? 'unnamed') : 'none'),
    line: () => screen.queryByTestId('recording-check')?.textContent ?? '',
    /** The same line, if it is where a screen reader announces it. A refusal has a sentence of its own there. */
    announced: () => document.querySelector('[aria-live="polite"] [data-testid="recording-check"]')?.textContent ?? '',
    rows: () => h.getConsentCalls().map((c) => `${c.path.split('/')[5]} ${c.connectionId} ${c.decision}`),
    connectionId: () => room().localParticipant.sid,
    stop() { unsubscribe(); h.stop(); },
  };
  return page;
}

export type Page = Awaited<ReturnType<typeof openPage>>;

/** In the meeting with every device on, having agreed to rec-1 by its id. */
export async function agreedToRec1(): Promise<Page> {
  const page = await openPage(REC_1, true);
  await page.join();
  await page.stay();
  await page.turn('share', true);
  return page;
}
