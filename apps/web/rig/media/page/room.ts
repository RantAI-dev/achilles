import {
  AudioPresets, DisconnectReason, LocalAudioTrack, LocalVideoTrack, Room, RoomEvent, TrackEvent, VideoPreset, VideoQuality,
  type LocalTrackPublication, type RemoteParticipant, type RemoteTrackPublication, type TrackPublishOptions,
} from 'livekit-client';
import type { Commands } from '../driver/protocol.ts';
import type { Source } from '../types.ts';
import type { Emit } from './emit.ts';
import { holdBack, type Held, type Signalling } from './holdBack.ts';
import { offerOnlyH264 } from './insist.ts';
import { loseSignalWhilePublishing } from './interrupt.ts';
import { lookAt } from './look.ts';
import { reportSession } from './session.ts';
import type { Sending } from './sending.ts';
import { startSignalSpy } from './signalSpy.ts';
import { isPicture } from '../signal/people.ts';
import { sourceOf, trackSource } from './sources.ts';
import { mediaRows } from './stats.ts';
import type { Watching } from './watching.ts';

/** The part of the message to the server that says which size a video is wanted in. */
type Settings = { width: number; height: number; disabled: boolean };
type Needs<K extends keyof Commands> = Commands[K]['needs'];

function publishOptions({ source, size = 'small', codec = 'vp8', dtx = false }: Needs<'publish'>): TrackPublishOptions {
  if (source === 'screen_share_audio') return { audioPreset: AudioPresets.musicStereo, dtx: false, red: false };
  if (source === 'microphone') return { dtx };
  if (size !== 'small') return { videoCodec: codec };
  return {
    videoCodec: codec,
    videoEncoding: { maxBitrate: 500_000, maxFramerate: 15 },
    videoSimulcastLayers: [new VideoPreset(320, 180, 120_000, 15)],
  };
}

/** One stay in a room, with the options of our product unless the command says otherwise. */
export async function joinRoom(who: string, given: Needs<'join'>, watching: Watching, sending: Sending, emit: Emit) {
  const { url, token, autoSubscribe = true, adaptiveStream = true, dynacast = true, holdCandidate, holdOffer, spySignal } = given;
  // With one connection, the default, the first offer is part of the join address and can not be held.
  const room = new Room({ adaptiveStream, dynacast, disconnectOnPageLeave: false, ...(holdOffer && { singlePeerConnection: false }) });
  const state = (name: string, detail?: Record<string, unknown>) => emit({ k: 'state', t: Date.now(), who, name, detail });
  const spy = spySignal ? startSignalSpy(state) : null;
  const away = new Map<RemoteTrackPublication, () => void>();
  const asked = new Map<RemoteTrackPublication, { width: number; height: number; visible: boolean }>();

  for (const event of [
    RoomEvent.Connected, RoomEvent.Reconnecting, RoomEvent.SignalReconnecting, RoomEvent.Reconnected,
    RoomEvent.RecordingStatusChanged, RoomEvent.MediaDevicesError,
  ] as const) {
    room.on(event, (value?: unknown) => state(event, value === undefined ? undefined : { value: String(value) }));
  }
  room.on(RoomEvent.Disconnected, (reason) =>
    state(RoomEvent.Disconnected, { reason: reason === undefined ? 'none given' : DisconnectReason[reason] }));
  for (const event of [RoomEvent.ParticipantConnected, RoomEvent.ParticipantDisconnected] as const) {
    room.on(event, (person: RemoteParticipant) => state(event, { person: person.identity, sid: person.sid }));
  }
  for (const event of [RoomEvent.TrackMuted, RoomEvent.TrackUnmuted] as const) {
    room.on(event, (publication, person) => state(event, { person: person.identity, source: publication.source }));
  }
  room.on(RoomEvent.ActiveSpeakersChanged, (people) => state('activeSpeakers', { people: people.map((p) => p.identity) }));
  room.on(RoomEvent.ConnectionQualityChanged, (quality, person) => state('quality', { person: person.identity, quality }));
  room.on(RoomEvent.DataReceived, (bytes, person, _kind, topic) =>
    state('data', { from: person?.identity, topic, text: new TextDecoder().decode(bytes) }));
  room.on(RoomEvent.TrackUnpublished, (publication, person) =>
    state('trackUnpublished', { person: person.identity, source: sourceOf(publication.source), track: publication.trackSid }));
  room.on(RoomEvent.ParticipantPermissionsChanged, (_prev, person) =>
    state('permissionsChanged', {
      person: person.identity,
      canPublish: person.permissions?.canPublish ?? false,
      canSubscribe: person.permissions?.canSubscribe ?? false,
      canPublishData: person.permissions?.canPublishData ?? false,
    }));

  room.on(RoomEvent.TrackSubscribed, (track, publication, person) => {
    const source = sourceOf(publication.source);
    state('trackSubscribed', { from: person.identity, source, sid: person.sid, track: publication.trackSid });
    publication.on(TrackEvent.UpdateSettings, (settings: Settings) => {
      asked.set(publication, { width: settings.width, height: settings.height, visible: !settings.disabled });
    });
    try {
      const stop = isPicture(source)
        ? watching.see(person.identity, source, (video) => {
            track.attach(video);
            return () => void track.detach(video);
          })
        : watching.hear(person.identity, source, track.mediaStreamTrack);
      away.set(publication, stop);
    } catch (error) {
      state('error', { what: 'watch', error: String(error) });
    }
  });
  room.on(RoomEvent.TrackUnsubscribed, (_track, publication, person) => {
    state('trackUnsubscribed', { from: person.identity, source: sourceOf(publication.source), sid: person.sid });
    away.get(publication)?.();
    away.delete(publication);
    asked.delete(publication);
  });

  const hold = (what: Held, ms: number) =>
    holdBack((room as unknown as { engine: { client: Signalling } }).engine.client, what, ms, (name) => state(name, { what }));
  if (holdCandidate) hold('candidate', holdCandidate);
  if (holdOffer) {
    hold('offer', holdOffer);
    hold('answer', holdOffer);
  }

  const began = performance.now();
  await room.connect(url, token, { autoSubscribe });
  const session = reportSession(room, (detail) => state('session', detail));

  async function measure() {
    const t = Date.now();
    const work: Promise<void>[] = [session.look()];
    for (const { track, source } of room.localParticipant.trackPublications.values()) {
      if (!track) continue;
      const about = { t, who, from: who, source: sourceOf(source) };
      const codec = isPicture(about.source) ? undefined : session.sentCodec(track.mediaStreamTrack);
      work.push(track.getRTCStatsReport().then((report) => mediaRows(report ?? new Map(), about, codec).forEach(emit)));
    }
    for (const person of room.remoteParticipants.values()) {
      for (const publication of person.trackPublications.values()) {
        if (!publication.track) continue;
        const source = sourceOf(publication.source);
        const about = { t, who, from: person.identity, source };
        work.push(publication.track.getRTCStatsReport().then((report) => mediaRows(report ?? new Map(), about).forEach(emit)));
        const size = asked.get(publication as RemoteTrackPublication);
        if (size) emit({ k: 'asked', t, viewer: who, from: person.identity, source, ...size });
      }
    }
    await Promise.all(work);
  }
  const timer = setInterval(() => void measure().catch((error) => state('error', { what: 'stats', error: String(error) })), 1000);

  const own = (source: Source): LocalTrackPublication => {
    const found = room.localParticipant.getTrackPublication(trackSource(source));
    if (!found) throw new Error(`${who} does not publish ${source}`);
    return found;
  };
  return {
    joined: {
      ms: performance.now() - began,
      server: room.serverInfo?.version,
      identity: room.localParticipant.identity,
    } satisfies Commands['join']['gives'],

    async publish(needs: Needs<'publish'>): Promise<Commands['publish']['gives']> {
      const start = performance.now();
      if (needs.loseSignal) loseSignalWhilePublishing(room, needs.loseSignal, () => state('signalLost', { source: needs.source }));
      if (needs.holdOffer) hold('offer', needs.holdOffer);
      const done = needs.insist ? offerOnlyH264(room, (name, codecs) => state(name, { codecs })) : undefined;
      try {
        const raw = sending.start(needs);
        let track: MediaStreamTrack | LocalVideoTrack | LocalAudioTrack = raw;
        if (needs.muted) {
          const local = isPicture(needs.source) ? new LocalVideoTrack(raw) : new LocalAudioTrack(raw);
          await local.mute();
          track = local;
        }
        const publication = await room.localParticipant.publishTrack(track, {
          source: trackSource(needs.source),
          ...publishOptions(needs),
        });
        return { ms: performance.now() - start, trackId: publication.trackSid };
      } finally {
        done?.();
      }
    },
    async mute({ source, muted }: Needs<'mute'>) {
      await (muted ? own(source).mute() : own(source).unmute());
      return null;
    },
    async unpublish({ source }: Needs<'unpublish'>) {
      const { track } = own(source);
      if (track) await room.localParticipant.unpublishTrack(track, true);
      sending.stop(source);
      return null;
    },
    async subscribe({ from, source, on, settings }: Needs<'subscribe'>) {
      const publication = room.remoteParticipants.get(from)?.getTrackPublication(trackSource(source));
      if (!publication) throw new Error(`${from} does not publish ${source}`);
      const remote = publication as RemoteTrackPublication;
      remote.setSubscribed(on);
      if (on && settings) {
        if (settings.quality) remote.setVideoQuality(VideoQuality[settings.quality]);
        else remote.setVideoDimensions({ width: settings.width, height: settings.height });
      }
      return null;
    },
    async sendData({ text, topic, to, reliable = true }: Needs<'sendData'>) {
      const destinationIdentities = to?.length ? to : undefined;
      await room.localParticipant.publishData(new TextEncoder().encode(text), { reliable, topic, destinationIdentities });
      return null;
    },
    async show({ from, source, half }: Needs<'show'>) {
      watching.show(from, source, half);
      return null;
    },
    look: () => Promise.resolve(lookAt(room)),
    describe: () => Promise.resolve(session.describe()),
    async talk({ on }: Needs<'talk'>) {
      sending.talk(on);
      return null;
    },
    async simulate({ scenario }: Needs<'simulate'>) {
      await room.simulateScenario(scenario);
      return null;
    },
    async holdSignal({ on }: Needs<'holdSignal'>) {
      if (!spy) throw new Error(`${who} did not join with spySignal`);
      spy.hold(room, on);
      return null;
    },
    async leave() {
      clearInterval(timer);
      sending.stopAll();
      await room.disconnect();
      spy?.stop();
      return null;
    },
  };
}

export type Stay = Awaited<ReturnType<typeof joinRoom>>;
