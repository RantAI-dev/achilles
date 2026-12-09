import type { ConnectionState, DisconnectReason, Room, Track } from 'livekit-client';
import { requireDeviceSwitched, toDeviceOptions } from './deviceOptions';
import {
  MEDIA_TOPICS,
  MEETING_REACTIONS,
  type MediaConnectionState,
  type MediaDisconnectReason,
  type MediaParticipantState,
  type MediaReactionEvent,
  type MediaSession,
  type MediaSessionAdapter,
  type MediaSessionSnapshot,
  type MediaTrackSource,
  type MeetingReaction,
} from './mediaSession';

type LiveKitModule = typeof import('livekit-client');
type AnyParticipant = Room['localParticipant'] | NonNullable<ReturnType<Room['remoteParticipants']['get']>>;

const REACTION_TTL_MS = 4000;
const MAX_REACTIONS = 20;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function resolveUserId(identity: string, metadata?: string): string {
  if (metadata) {
    try {
      const parsed = JSON.parse(metadata) as { userId?: unknown };
      if (typeof parsed.userId === 'string' && parsed.userId.length > 0) {
        return parsed.userId;
      }
    } catch {
      // Ignore malformed participant metadata and fall back to identity.
    }
  }
  return identity;
}

function mapConnectionState(lk: LiveKitModule, state: ConnectionState): MediaConnectionState {
  switch (state) {
    case lk.ConnectionState.Connected:
      return 'connected';
    case lk.ConnectionState.Connecting:
      return 'connecting';
    case lk.ConnectionState.Reconnecting:
    case lk.ConnectionState.SignalReconnecting:
      return 'reconnecting';
    case lk.ConnectionState.Disconnected:
      return 'disconnected';
  }
}

function mapDisconnectReason(
  lk: LiveKitModule,
  reason: DisconnectReason | undefined,
  leftByUser: boolean
): MediaDisconnectReason {
  if (leftByUser || reason === lk.DisconnectReason.CLIENT_INITIATED) {
    return 'left';
  }
  switch (reason) {
    case lk.DisconnectReason.PARTICIPANT_REMOVED:
      return 'removed';
    case lk.DisconnectReason.ROOM_DELETED:
      return 'room_closed';
    case lk.DisconnectReason.SIGNAL_CLOSE:
    case lk.DisconnectReason.STATE_MISMATCH:
    case lk.DisconnectReason.JOIN_FAILURE:
    case lk.DisconnectReason.SERVER_SHUTDOWN:
      return 'network';
    default:
      return 'unknown';
  }
}

function mapTrackSource(lk: LiveKitModule, source: MediaTrackSource): Track.Source {
  switch (source) {
    case 'camera':
      return lk.Track.Source.Camera;
    case 'microphone':
      return lk.Track.Source.Microphone;
    case 'screen_share':
      return lk.Track.Source.ScreenShare;
  }
}

function participantState(
  p: AnyParticipant,
  isLocal: boolean,
  userId: string,
  activeSpeakers: Set<string>,
  handRaisedByIdentity: Set<string>
): MediaParticipantState {
  return {
    identity: p.identity,
    userId,
    isLocal,
    micOn: Boolean(p.isMicrophoneEnabled),
    cameraOn: Boolean(p.isCameraEnabled),
    screenSharing: Boolean(p.isScreenShareEnabled),
    isSpeaking: activeSpeakers.has(p.identity) || Boolean(p.isSpeaking),
    handRaised: handRaisedByIdentity.has(p.identity),
  };
}

export function createLiveKitAdapter(): MediaSessionAdapter {
  return {
    async connect(options): Promise<MediaSession> {
      const lk = await import('livekit-client');
      const room = new lk.Room({ adaptiveStream: true, dynacast: true });

      const listeners = new Set<() => void>();
      const handRaisedByIdentity = new Set<string>();
      const reactionTimers = new Map<string, ReturnType<typeof setTimeout>>();
      let reactions: MediaReactionEvent[] = [];
      let reactionSeq = 0;
      let connection: MediaConnectionState = 'connecting';
      let mutedByHost = false;
      let disconnectReason: MediaDisconnectReason | null = null;
      let localMicToggleDepth = 0;
      let localMicMuted = !options.micOn;
      let leaving = false;
      let leftByUser = false;

      function buildSnapshot(): MediaSessionSnapshot {
        const activeSpeakers = new Set((room.activeSpeakers ?? []).map((p) => p.identity));
        const participants: MediaParticipantState[] = [
          participantState(
            room.localParticipant,
            true,
            options.userId,
            activeSpeakers,
            handRaisedByIdentity
          ),
        ];
        for (const remote of room.remoteParticipants.values()) {
          participants.push(
            participantState(
              remote,
              false,
              resolveUserId(remote.identity, remote.metadata),
              activeSpeakers,
              handRaisedByIdentity
            )
          );
        }
        return {
          connection,
          participants,
          reactions: [...reactions],
          mutedByHost,
          disconnectReason,
        };
      }

      let snapshot: MediaSessionSnapshot = buildSnapshot();

      function emit(): void {
        snapshot = buildSnapshot();
        for (const listener of [...listeners]) {
          listener();
        }
      }

      function clearReactionTimers(): void {
        for (const timer of reactionTimers.values()) {
          clearTimeout(timer);
        }
        reactionTimers.clear();
      }

      function pushReaction(identity: string, userId: string, reaction: MeetingReaction): void {
        const id = `rxn-${++reactionSeq}`;
        const event: MediaReactionEvent = {
          id,
          identity,
          userId,
          reaction,
          at: Date.now(),
        };
        reactions = [...reactions, event].slice(-MAX_REACTIONS);
        const timer = setTimeout(() => {
          reactionTimers.delete(id);
          reactions = reactions.filter((r) => r.id !== id);
          emit();
        }, REACTION_TTL_MS);
        reactionTimers.set(id, timer);
        emit();
      }

      room.on(lk.RoomEvent.ConnectionStateChanged, (state) => {
        connection = mapConnectionState(lk, state);
        emit();
      });

      room.on(lk.RoomEvent.Disconnected, (reason) => {
        connection = 'disconnected';
        disconnectReason = mapDisconnectReason(lk, reason, leftByUser);
        emit();
      });

      room.on(lk.RoomEvent.ParticipantConnected, (participant) => {
        if (handRaisedByIdentity.has(options.identity)) {
          const payload = encoder.encode(JSON.stringify({ raised: true }));
          void room.localParticipant
            .publishData(payload, {
              reliable: true,
              topic: MEDIA_TOPICS.hand,
              destinationIdentities: [participant.identity],
            })
            .catch(() => {});
        }
        emit();
      });

      room.on(lk.RoomEvent.Reconnected, () => {
        if (handRaisedByIdentity.has(options.identity)) {
          const payload = encoder.encode(JSON.stringify({ raised: true }));
          void room.localParticipant
            .publishData(payload, {
              reliable: true,
              topic: MEDIA_TOPICS.hand,
            })
            .catch(() => {});
        }
        emit();
      });

      room.on(lk.RoomEvent.ParticipantDisconnected, (participant) => {
        handRaisedByIdentity.delete(participant.identity);
        emit();
      });

      room.on(lk.RoomEvent.TrackMuted, (pub, participant) => {
        if (
          participant.identity === room.localParticipant.identity &&
          pub?.source === lk.Track.Source.Microphone &&
          !leaving &&
          !leftByUser &&
          localMicToggleDepth === 0 &&
          !localMicMuted
        ) {
          mutedByHost = true;
        }
        emit();
      });

      room.on(lk.RoomEvent.TrackUnmuted, (pub, participant) => {
        if (
          participant.identity === room.localParticipant.identity &&
          pub?.source === lk.Track.Source.Microphone
        ) {
          localMicMuted = false;
          mutedByHost = false;
        }
        emit();
      });

      const refreshEvents = [
        lk.RoomEvent.TrackPublished,
        lk.RoomEvent.TrackUnpublished,
        lk.RoomEvent.TrackSubscribed,
        lk.RoomEvent.TrackUnsubscribed,
        lk.RoomEvent.LocalTrackPublished,
        lk.RoomEvent.LocalTrackUnpublished,
        lk.RoomEvent.ActiveSpeakersChanged,
      ] as const;

      // A track can arrive after its tile asked for it (a remote camera is subscribed a moment after
      // the participant shows up), so every attach is a binding that follows the current track.
      interface TrackBinding {
        identity: string;
        source: MediaTrackSource;
        element: HTMLMediaElement;
        track: Track | null;
      }
      const bindings = new Set<TrackBinding>();
      const rebind = (binding: TrackBinding) => {
        const participant =
          binding.identity === room.localParticipant.identity
            ? room.localParticipant
            : room.remoteParticipants.get(binding.identity);
        const track = participant?.getTrackPublication(mapTrackSource(lk, binding.source))?.track ?? null;
        if (track === binding.track) return;
        binding.track?.detach(binding.element);
        binding.track = track;
        track?.attach(binding.element);
      };

      for (const eventName of refreshEvents) {
        room.on(eventName, () => {
          for (const binding of bindings) rebind(binding);
          emit();
        });
      }

      room.on(
        lk.RoomEvent.DataReceived,
        (payload, participant, _kind, topic) => {
          if (!participant) return;
          const senderIdentity = participant.identity;

          let parsed: unknown;
          try {
            parsed = JSON.parse(decoder.decode(payload));
          } catch {
            return;
          }
          if (!parsed || typeof parsed !== 'object') return;

          if (topic === MEDIA_TOPICS.hand) {
            const raised = (parsed as { raised?: unknown }).raised;
            if (typeof raised !== 'boolean') return;
            if (raised) {
              handRaisedByIdentity.add(senderIdentity);
            } else {
              handRaisedByIdentity.delete(senderIdentity);
            }
            emit();
            return;
          }

          if (topic === MEDIA_TOPICS.reaction) {
            const reaction = (parsed as { reaction?: unknown }).reaction;
            if (
              typeof reaction !== 'string' ||
              !(MEETING_REACTIONS as readonly string[]).includes(reaction)
            ) {
              return;
            }
            const userId = resolveUserId(senderIdentity, participant.metadata);
            pushReaction(senderIdentity, userId, reaction as MeetingReaction);
          }
        }
      );

      await room.connect(options.serverUrl, options.token);
      connection = mapConnectionState(lk, room.state ?? lk.ConnectionState.Connected);

      // A refused or missing device must not cost the join: the user stays in with it off, and the
      // snapshot shows it off, which the UI turns into a notice.
      await room.localParticipant.setMicrophoneEnabled(options.micOn).catch(() => undefined);
      await room.localParticipant.setCameraEnabled(options.cameraOn).catch(() => undefined);
      emit();

      return {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        async setMicrophone(on) {
          if (on) {
            localMicMuted = false;
            mutedByHost = false;
            await room.localParticipant.setMicrophoneEnabled(true);
            emit();
            return;
          }
          localMicMuted = true;
          localMicToggleDepth += 1;
          try {
            await room.localParticipant.setMicrophoneEnabled(false);
          } finally {
            localMicToggleDepth -= 1;
          }
          emit();
        },
        async setCamera(on) {
          await room.localParticipant.setCameraEnabled(on);
          emit();
        },
        async setScreenShare(on) {
          await room.localParticipant.setScreenShareEnabled(on);
          emit();
        },
        async setHandRaised(raised) {
          if (raised) {
            handRaisedByIdentity.add(options.identity);
          } else {
            handRaisedByIdentity.delete(options.identity);
          }
          emit();
          const payload = encoder.encode(JSON.stringify({ raised }));
          await room.localParticipant.publishData(payload, {
            reliable: true,
            topic: MEDIA_TOPICS.hand,
          });
        },
        async sendReaction(reaction) {
          if (!(MEETING_REACTIONS as readonly string[]).includes(reaction)) {
            return;
          }
          pushReaction(options.identity, options.userId, reaction);
          const payload = encoder.encode(JSON.stringify({ reaction }));
          await room.localParticipant.publishData(payload, {
            reliable: false,
            topic: MEDIA_TOPICS.reaction,
          });
        },
        attach(identity, source, element) {
          const binding: TrackBinding = { identity, source, element, track: null };
          bindings.add(binding);
          rebind(binding);
          return () => {
            bindings.delete(binding);
            binding.track?.detach(element);
            binding.track = null;
          };
        },
        async listDevices(kind) {
          return toDeviceOptions(await lk.Room.getLocalDevices(kind, false), kind);
        },
        getActiveDevice(kind) {
          return room.getActiveDevice(kind);
        },
        async switchDevice(kind, deviceId) {
          requireDeviceSwitched(await room.switchActiveDevice(kind, deviceId));
        },
        async leave() {
          if (leftByUser) return;
          leftByUser = true;
          leaving = true;
          clearReactionTimers();
          try {
            await room.disconnect();
          } finally {
            leaving = false;
          }
          if (disconnectReason === null) {
            connection = 'disconnected';
            disconnectReason = 'left';
            emit();
          }
        },
      };
    },
  };
}
