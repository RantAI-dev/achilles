/** A made-up server with its pages, so that a whole case runs without a browser: who sends is seen and heard. */
import { numberOf, isPicture } from '../../signal/people.ts';
import { symbolAt } from '../../signal/melody.ts';
import type { Commands } from '../../driver/protocol.ts';
import type { Stack } from '../../stack/stack.ts';
import type { Grants } from '../../stack/token.ts';
import type { Address, WireCommands } from '../../wire/protocol.ts';
import type { PersonNo, RigEvent, Source, StateEvent, StepMark, TcCounters } from '../../types.ts';
import { runCase } from '../runCase.ts';
import type { Case } from '../types.ts';
import { madeUpSignalling, SERVER, type Track, type Wired, type WrongSignals } from './signalling.ts';

const TICK = 100;
/** Nobody looks more often than this, because following a melody is what takes the time here. */
const LOOK = 500;
/** From the page that sends to the ear of the one who listens. */
const LATE = 90;
/** How long the server keeps the place of somebody who is cut off. */
const GIVES_UP_MS = 15_000;

/** What goes wrong. Without any of it every case has to pass. */
export interface Wrong extends WrongSignals {
  /** Changes or drops what the pages tell, as a server with a fault would. */
  event?(event: RigEvent): RigEvent | null;
  /** Something is told that did not happen, `ms` after an event. The same event again when `what` is absent. */
  adds?: { after(event: StateEvent): boolean; ms: number; what?: Partial<StateEvent> | RigEvent };
  /** The server never answers the offer for H.264. */
  noAnswer?: boolean;
  /** Who was removed goes on getting everything. */
  removedStillGets?: boolean;
  /** No fault: how often somebody looks, for a long case with much sound. */
  looksEvery?: number;
  /** What the rules on the network counted. */
  counted?: Partial<TcCounters>;
}

interface Page {
  name: string;
  identity?: string;
  sid: string;
  /** Null for somebody who is not in the call. */
  room: string | null;
  /** The room whose media comes. */
  gets: string | null;
  displayName?: string;
  metadata?: string;
  attributes?: Record<string, string>;
  cut: boolean;
  /** Paints nothing until then. */
  rests: number;
  tracks: Map<Source, Track & { number: PersonNo; since: number; silent: boolean }>;
  /** Somebody without a browser. */
  wired?: Wired;
  /** True for a browser page using spySignal. */
  browser?: boolean;
  /** Tracks this viewer has explicitly unsubscribed from. */
  unsubscribed?: Set<string>;
  /** Requested video heights per track key (`from:source`). */
  heights?: Map<string, number>;
  /** When false, tracks are only subscribed explicitly. */
  autoSubscribe?: boolean;
  /** Tracks this viewer has explicitly subscribed to. */
  subscribed?: Set<string>;
  /** Cumulative outbound RTP bytes per layer rid. */
  layerBytes?: Map<string, number>;
  /** Data messages buffered while a joining peer connection offer is held. */
  bufferedData?: { from?: string; topic?: string; text: string }[];
}

const pageOf = (name: string): Page => ({ name, sid: '', room: null, gets: null, cut: false, rests: 0, tracks: new Map() });

export function madeUpCall(wrong: Wrong = {}) {
  let now = 1000;
  let sids = 0;
  const pages = new Map<string, Page>();
  const later: { at: number; what(): void }[] = [];
  let told: RigEvent[] = [];
  let { adds } = wrong;

  const emit = (event: RigEvent) => {
    const kept = wrong.event ? wrong.event(event) : event;
    if (kept) told.push(kept);
  };
  const at = (ms: number, what: () => void) => void later.push({ at: now + ms, what });
  const state = (who: string, name: string, detail?: Record<string, unknown>) => {
    const page = pages.get(who);
    if (page?.wired && !page.browser && !name.startsWith('signal.')) return;
    const event: StateEvent = { k: 'state', t: now, who, name, detail };
    emit(event);
    if (!adds?.after(event)) return;
    const { ms, what } = adds;
    adds = undefined;
    at(ms, () => emit({ ...event, ...what, t: now } as RigEvent));
  };
  const inside = (room: string | null) => [...pages.values()].filter((page) => room !== null && page.room === room);
  const others = (page: Page) => inside(page.room).filter((each) => each !== page);
  const signalling = madeUpSignalling({ wrong, inside, state, at });

  const symbols = (track: { number: PersonNo; since: number; silent: boolean }) =>
    Array.from({ length: TICK / 10 }, (_, i) => {
      const into = now - TICK + i * 10 + 5 - LATE - track.since;
      return track.silent || into < 0 ? -1 : symbolAt(track.number, Math.floor(into / 60));
    });
  /** What came in the last tenth of a second. */
  function media() {
    for (const viewer of pages.values()) {
      for (const from of inside(viewer.gets)) {
        if (from === viewer || viewer.cut || from.cut || (viewer.wired && !viewer.browser)) continue;
        for (const [source, track] of from.tracks) {
          if (track.muted || viewer.unsubscribed?.has(`${from.name}:${source}`)) continue;
          if (viewer.autoSubscribe === false && !viewer.subscribed?.has(`${from.name}:${source}`)) continue;
          const about = { t: now, viewer: viewer.name, from: from.name, source };
          const height = viewer.heights?.get(`${from.name}:${source}`) ?? 360;
          if (!isPicture(source)) emit({ k: 'tone', ...about, t: now - TICK, hop: 10, symbols: symbols(track) });
          else if (now - 50 >= track.since && now >= from.rests) emit({ k: 'picture', ...about, stamp: (now - 50) % 2 ** 24, saw: track.number, width: height === 180 ? 320 : 640, height });
          if (now % 1000 === 0) emit({ k: 'stats', t: now, who: viewer.name, from: from.name, source, dir: 'in', codec: isPicture(source) ? 'video/VP8' : 'audio/opus', bytes: 1000 });
        }
      }
    }
    if (now % 1000 === 0) {
      for (const from of pages.values()) {
        if (!from.room || !from.tracks.has('camera') || from.cut || (from.wired && !from.browser)) continue;
        from.layerBytes ??= new Map();
        const viewers = inside(from.room).filter((v) =>
          v !== from && !v.unsubscribed?.has(`${from.name}:camera`) && (
            (!(v.wired && !v.browser) && v.autoSubscribe !== false) || v.heights?.has(`${from.name}:camera`)
          ));
        const maxHeight = viewers.reduce((best, v) => Math.max(best, v.heights?.get(`${from.name}:camera`) ?? 720), 0);
        for (const [rid, minHeight, step] of [['q', 180, 10_000], ['h', 360, 20_000], ['f', 720, 40_000]] as const) {
          const prev = from.layerBytes.get(rid) ?? 0;
          const bytes = maxHeight >= minHeight ? prev + step : prev;
          from.layerBytes.set(rid, bytes);
          emit({ k: 'stats', t: now, who: from.name, from: from.name, source: 'camera', dir: 'out', codec: 'video/VP8', rid, bytes });
        }
      }
    }
  }
  function pass(ms: number) {
    for (const until = now + Math.max(wrong.looksEvery ?? LOOK, Math.ceil(ms / TICK) * TICK); now < until; ) {
      now += TICK;
      for (const due of later.filter((each) => each.at <= now)) {
        later.splice(later.indexOf(due), 1);
        due.what();
      }
      media();
    }
    return Promise.resolve();
  }

  const gives = (to: Page, from: Page, source: Source) => {
    if (to.autoSubscribe === false) return;
    state(to.name, 'trackSubscribed', { from: from.name, source, sid: from.sid, track: from.tracks.get(source)?.sid });
  };
  function comes(page: Page, room: string) {
    signalling.opens(room);
    Object.assign(page, { room, gets: room, sid: `PA_${++sids}` });
    for (const other of others(page)) {
      state(other.name, 'participantConnected', { person: page.name });
      for (const source of other.tracks.keys()) gives(page, other, source);
      for (const source of page.tracks.keys()) gives(other, page, source);
    }
    signalling.news(page);
  }
  function goes(page: Page, reason?: string) {
    for (const other of others(page)) state(other.name, 'participantDisconnected', { person: page.name });
    if (reason) state(page.name, 'disconnected', { reason });
    if (reason && page.wired) signalling.sentAway(page.name, reason);
    const { room } = page;
    page.room = null;
    if (room !== null) {
      signalling.news(page, 'DISCONNECTED', room);
      signalling.empties(room);
    }
    if (!wrong.removedStillGets) page.gets = null;
  }
  const again = (page: Page) => {
    const { room } = page;
    goes(page);
    comes(page, room!);
    state(page.name, 'reconnected');
  };
  const view = ({ name, sid, tracks }: Page) =>
    ({ identity: name, sid, tracks: [...tracks].map(([source, track]) => ({ source, sid: track.sid, muted: track.muted ?? false })) });

  /** Something of a page waits. Nobody else lets the time pass while the case waits for it. */
  async function held(page: Page, what: 'offer', ms: number) {
    let waits = true;
    state(page.name, 'held', { what });
    at(ms, () => {
      waits = false;
      state(page.name, 'released', { what });
    });
    while (waits) {
      await new Promise((done) => setImmediate(done));
      await pass(TICK);
    }
  }
  async function publish(page: Page, { source, person, insist, loseSignal, holdOffer, muted }: Commands['publish']['needs']) {
    if (holdOffer) await held(page, 'offer', holdOffer);
    if (insist) {
      state(page.name, 'offers', { codecs: ['h264'] });
      if (wrong.noAnswer) return new Promise(() => {});
      state(page.name, 'answered', { codecs: ['vp8', 'rtx'] });
    }
    if (loseSignal) {
      state(page.name, 'signalReconnecting');
      state(page.name, 'reconnected');
    }
    const number = numberOf(person, source);
    const sid = `TR_${++sids}`;
    if (source === 'camera') cameraPublishCount++;
    page.tracks.set(source, { sid, number, since: now, silent: false, muted: muted ?? false });
    if (!isPicture(source)) emit({ k: 'melody-start', t: now, who: page.name, source, person: number, ctx: now / 1000 });
    emit({ k: 'clock', t: now, who: page.name, ctx: now / 1000 });
    if (!wrong.noQuality) state(page.name, 'quality', { person: page.name, quality: 'excellent' });
    for (const other of others(page)) gives(other, page, source);
    signalling.news(page);
    return { ms: 0, trackId: sid };
  }
  let subscribeCount = 0;
  let cameraPublishCount = 0;
  let pendingAnnounced = 0;
  function unpublish(page: Page, source: Source) {
    const track = page.tracks.get(source)!;
    page.tracks.delete(source);
    for (const other of others(page)) {
      state(other.name, 'trackUnpublished', { person: page.name, source, track: track.sid });
    }
    signalling.without(track, page.room);
    signalling.news(page);
  }
  const speaks = (page: Page, on: boolean) => {
    page.tracks.get('microphone')!.silent = !on;
    at(300, () => inside(page.room).forEach(({ name }) => state(name, 'activeSpeakers', { people: on ? [page.name] : [] })));
  };
  const send = (room: string | null, text: string, topic: string | undefined, to: readonly string[] = [], from?: string) => {
    for (const member of inside(room)) {
      if (member.name === from || (to.length > 0 && !to.includes(member.name))) continue;
      if (member.bufferedData) member.bufferedData.push({ from, topic, text });
      else state(member.name, 'data', { from, topic, text });
    }
  };

  function tell(who: string, name: string, needs: unknown): Promise<unknown> {
    const page = pages.get(who)!;
    if (name === 'publish') return publish(page, needs as Commands['publish']['needs']);
    if (name === 'look') return Promise.resolve({ state: 'connected', recording: false, me: view(page), others: others(page).map(view) });
    if (name === 'describe') {
      const extra = wrong.sdpGrows ? subscribeCount : 0;
      const bytes = 1200 + extra * 300 + (wrong.sdpBytesPerRound ?? 0) * subscribeCount;
      return Promise.resolve({ connection: 'subscriber', sections: 4 + extra, bytes });
    }
    if (name === 'subscribe') {
      const { from, source, on, settings } = needs as Commands['subscribe']['needs'];
      page.unsubscribed ??= new Set();
      page.subscribed ??= new Set();
      page.heights ??= new Map();
      const key = `${from}:${source}`;
      if (on) {
        page.unsubscribed.delete(key);
        page.subscribed.add(key);
        if (settings) page.heights.set(key, settings.height);
        subscribeCount++;
        const sender = pages.get(from);
        if (sender?.tracks.has(source)) state(who, 'trackSubscribed', { from, source, sid: sender.sid, track: sender.tracks.get(source)!.sid });
      } else {
        page.unsubscribed.add(key);
        page.subscribed.delete(key);
        const sender = pages.get(from);
        if (!wrong.dropUnsubscribe) state(who, 'trackUnsubscribed', { from, source, sid: sender?.sid });
      }
      return Promise.resolve(null);
    }
    if (name === 'leave') goes(page);
    if (name === 'reload') state(who, 'page', { agent: 'HeadlessChrome/154.0.0.0' });
    if (name === 'mute') {
      const { source, muted } = needs as Commands['mute']['needs'];
      const track = page.tracks.get(source);
      if (track && !(wrong.losesQuickMute && muted && source === 'camera' && cameraPublishCount >= 2)) {
        track.muted = muted;
        for (const each of inside(page.room)) state(each.name, muted ? 'trackMuted' : 'trackUnmuted', { person: page.name, source });
        signalling.news(page);
      }
      return Promise.resolve(null);
    }
    if (name === 'unpublish') unpublish(page, (needs as Commands['unpublish']['needs']).source);
    if (name === 'fault') page.rests = now + (needs as Commands['fault']['needs']).ms;
    if (name === 'talk') speaks(page, (needs as Commands['talk']['needs']).on);
    if (name === 'holdSignal') {
      const { on } = needs as Commands['holdSignal']['needs'];
      if (on) signalling.dropped(page);
      else signalling.resumed(page, page.wired!);
    }
    if (name === 'sendData') {
      const { text, topic, to } = needs as Commands['sendData']['needs'];
      send(page.room, text, topic, to, who);
    }
    if (name === 'simulate') {
      const full = (needs as Commands['simulate']['needs']).scenario === 'full-reconnect';
      state(who, full ? 'reconnecting' : 'signalReconnecting');
      at(300, () => (full ? again(page) : state(who, 'reconnected')));
    }
    return Promise.resolve(null);
  }

  const cut = (on: boolean) => {
    const ana = pages.get('ana')!;
    ana.cut = on;
    if (!on) return ana.sid === '' ? comes(ana, ana.room!) : undefined;
    at(GIVES_UP_MS, () => {
      if (!ana.cut) return;
      ana.sid = '';
      state('ana', 'reconnecting');
      for (const { name } of others(ana)) state(name, 'participantDisconnected', { person: 'ana' });
    });
  };
  const counters: TcCounters = { sentPackets: 0, sentBytes: 0, droppedPackets: 100, bypassedPackets: 0, ...wrong.counted };
  const begin = (step: StepMark['step']) => {
    const start = now;
    cut(true);
    return Promise.resolve(() => {
      cut(false);
      return Promise.resolve<StepMark>({ step, start, end: now, shaped: { up: counters, down: counters } });
    });
  };

  const stack = {
    pause: pass,
    tell,
    begin,
    pageOf: () => Promise.resolve(),
    async hold(step: StepMark['step'], ms: number) {
      const end = await begin(step);
      await pass(ms);
      return end();
    },
    join(who: string, { room }: { room: string }, { holdCandidate, holdOffer, spySignal, autoSubscribe }: Partial<Commands['join']['needs']> = {}) {
      const page = pageOf(who);
      page.autoSubscribe = autoSubscribe;
      if (spySignal) {
        page.browser = true;
        page.wired = { address: 'ours', holds: false, rights: { canSubscribe: true, canPublish: true, canPublishData: true }, open: null, again: false, wants: new Set() };
      }
      pages.set(who, page);
      comes(page, room);
      if (spySignal) signalling.joined(page, page.wired!, others(page));
      const holdKind = holdOffer ? 'offer' : holdCandidate ? 'candidate' : null;
      const holdMs = holdOffer ?? holdCandidate;
      if (holdKind && holdMs) {
        if (holdKind === 'offer') page.bufferedData = [];
        state(who, 'held', { what: holdKind });
        at(holdMs, () => {
          state(who, 'released', { what: holdKind });
          if (holdKind === 'offer') {
            state(who, 'connected');
            const flushed = page.bufferedData ?? [];
            page.bufferedData = undefined;
            for (const msg of flushed) state(who, 'data', msg);
          }
        });
      }
      return Promise.resolve({ ms: 0, identity: who });
    },
    wire: {
      server: SERVER,
      join(
        who: string,
        { room, canSubscribe = true, canPublish = true, canPublishData = true }: Grants,
        { address, holdsAnswers = false, autoSubscribe = true }: WireCommands['join']['needs'],
        as?: string,
        claims?: { name?: string; metadata?: string; attributes?: Record<string, string> },
      ) {
        const identity = as ?? who;
        for (const existing of inside(room)) {
          if ((existing.identity ?? existing.name) === identity) goes(existing, 'DUPLICATE_IDENTITY');
        }
        const wired: Wired = { address, holds: holdsAnswers, autoSubscribe, rights: { canSubscribe, canPublish, canPublishData }, open: null, again: false, wants: new Set() };
        const page: Page = { ...pageOf(who), identity, displayName: claims?.name, metadata: claims?.metadata, attributes: claims?.attributes, wired };
        const there = inside(room);
        pages.set(who, page);
        comes(page, room);
        return Promise.resolve(signalling.joined(page, wired, there));
      },
      knock: (who: string, _: Grants, kind: string, address: Address, door: 'join' | 'check') => Promise.resolve(signalling.knocked(who, kind, address, door)),
      answers: (who: string, on: boolean) => Promise.resolve(signalling.answers(pages.get(who)!, on)),
      subscribe: (who: string, tracks: string[]) => Promise.resolve(signalling.asksFor(pages.get(who)!, tracks)),
      settings: () => Promise.resolve(null),
      announce: (who: string, cid: string) => {
        pendingAnnounced++;
        if (pendingAnnounced <= 20) state(who, 'signal.trackPublished', { cid });
        else state(who, 'signal.requestResponse', { reason: 'LIMIT_EXCEEDED', addTrack: { cid } });
        const cleo = pages.get('cleo');
        if (cleo?.wired) signalling.news(cleo);
        return Promise.resolve(null);
      },
      leave(who: string) {
        const page = pages.get(who);
        if (page?.room) {
          goes(page);
          state(who, 'signal.closed', { code: 1000 });
        }
        return Promise.resolve(null);
      },
    },
    senders(room: string, count: number) {
      signalling.opens(room);
      for (let i = 1; i <= count; i++) {
        const name = `load-${i}`;
        const page = pageOf(name);
        Object.assign(page, {
          room,
          gets: room,
          sid: `PA_${++sids}`,
          // No browser: senders publish tracks without decoding incoming media in the mock.
          wired: { address: 'ours', holds: false, rights: { canSubscribe: false, canPublish: true, canPublishData: false }, open: null, again: false, wants: new Set() },
        });
        page.tracks.set('microphone', { sid: `TR_load_${i}`, number: 1, since: now, silent: false });
        pages.set(name, page);
      }
      return Promise.resolve();
    },
    service(method: string, body: Record<string, unknown>, grant: { roomList?: true }) {
      const room = body.room as string;
      if (method === 'DeleteRoom') for (const page of inside(room)) goes(page, 'ROOM_DELETED');
      if (method === 'RemoveParticipant') {
        const target = inside(room).find((p) => (p.identity ?? p.name) === body.identity) ?? pages.get(body.identity as string)!;
        goes(target, 'PARTICIPANT_REMOVED');
      }
      if (method === 'SendData') send(room, Buffer.from(body.data as string, 'base64').toString(), body.topic as string, body.destinationIdentities as string[]);
      return Promise.resolve(signalling.asked(method, body, grant));
    },
  } as unknown as Stack;
  const lines = () => {
    const next = told.map((event) => JSON.stringify(event));
    told = [];
    return next;
  };
  return { stack, lines, clock: { now: () => now, pause: pass } };
}

/** The whole case against the made-up server: what came of it, and which check failed. */
export async function play(which: Case, wrong: Wrong = {}, breakIt = false) {
  const { result, failure, reason } = await runCase(which, { ...madeUpCall(wrong), breakIt });
  return { result, check: failure?.check, came: failure?.came.join(', '), reason };
}
