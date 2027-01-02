import { requireDeviceSwitched, toDeviceOptions } from './deviceOptions';
import {
  appendHeldPlaceholders,
  cancelExpiringTimer,
  clearTimerMap,
  disableLocalScreenShare,
  handleRoomDataReceived,
  isRecorderParticipant,
  liveKitTransports,
  mapConnectionState,
  mapDisconnectReason,
  participantState,
  rebindTrackBinding,
  resolveUserId,
  shouldHoldDisconnectedParticipant,
  type AnyParticipant,
  type TrackBinding,
} from './livekitHelpers';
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
  type MeetingReaction,
} from './mediaSession';
import { createCameraQualityRule } from './cameraQualityRule';
import { createConnectionQualityTracker } from './connectionQuality';
import { createDevicesGoingOff } from './devicesGoingOff';
import { createDisconnectGrace } from './disconnectGrace';
import { createJoinDevices } from './joinDevices';
import { createKeptTracks } from './keptTracks';
import { sayLeaveGoodbye } from './leaveGoodbye';
import { createLocalLinkMonitor } from './localLinkMonitor';
import { disconnectOnPageHide } from './pageLeave';
import { createReconnectDecision } from './reconnectDecision';
import { setScreenShareWithAudio } from './screenShareConfig';
import { askForRaisedHands, resyncRaisedHandsOnReconnect, sendRaisedHand } from './raisedHand';
import { createSending } from './sending';
import { createPresenceHints } from './roomPresence';

const REACTION_TTL_MS = 4000;
const MAX_REACTIONS = 20;

const encoder = new TextEncoder();

export function createLiveKitAdapter(): MediaSessionAdapter {
  return {
    async connect(options): Promise<MediaSession> {
      const lk = await loadLiveKitClient();
      // VP8 only, so a recording needs one video decoder. No backup codec, which would go out on a sender of its own.
      const publishDefaults = { videoCodec: 'vp8', backupCodec: false } as const;
      const room = new lk.Room({ adaptiveStream: true, dynacast: true, disconnectOnPageLeave: false, publishDefaults });
      const kept = createKeptTracks(room, () => emit());
      const events = { published: lk.RoomEvent.LocalTrackPublished, resumed: lk.TrackEvent.UpstreamResumed };
      const { endSending, emptyTurnedOff, isStopped, stopTurnedOff: stopSending, ...sending } = createSending(room, events, () => !shouldSuppress(), kept);
      let stopPageLeave = () => {};

      const listeners = new Set<() => void>();
      const handRaisedByIdentity = new Set<string>();
      const reactionTimers = new Map<string, ReturnType<typeof setTimeout>>();
      const presence = createPresenceHints();
      const qualityTracker = createConnectionQualityTracker(() => emit());
      const cameraQuality = createCameraQualityRule(lk, room, () => qualityTracker.get(room.localParticipant.identity));
      const disconnectGrace = createDisconnectGrace(() => emit());
      const goingOff = createDevicesGoingOff(() => emit(), isStopped);
      const announcedTimers = new Map<string, ReturnType<typeof setTimeout>>();
      const leftTimers = new Map<string, ReturnType<typeof setTimeout>>();
      let reactions: MediaReactionEvent[] = [];
      let reactionSeq = 0;
      let connection: MediaConnectionState = 'connecting';
      let mutedByHost = false;
      let disconnectReason: MediaDisconnectReason | null = null;
      let localMicToggleDepth = 0;
      let localMicMuted = !options.micOn;
      let leaving = false;
      let leftByUser = false;
      let isRecording = Boolean(room.isRecording);
      let reconnectEpoch = 0;
      let localLinkDown = false;

      function buildSnapshot(): MediaSessionSnapshot {
        const activeSpeakers = new Set((room.activeSpeakers ?? []).map((p) => p.identity));
        const participants: MediaParticipantState[] = [
          goingOff.apply(kept.apply(participantState(
            lk,
            room.localParticipant,
            true,
            options.userId,
            activeSpeakers,
            handRaisedByIdentity,
            qualityTracker.get(room.localParticipant.identity)
          ))),
        ];
        for (const remote of room.remoteParticipants.values()) {
          if (isRecorderParticipant(lk, remote)) continue;
          if (presence.hasLeft(remote.identity)) continue;
          const state = participantState(
            lk,
            remote,
            false,
            resolveUserId(remote.identity, remote.metadata),
            activeSpeakers,
            handRaisedByIdentity,
            qualityTracker.get(remote.identity)
          );
          disconnectGrace.remember(state);
          participants.push(state);
        }
        // A hint's userId comes from the roster lookup, but it still never stands in for someone
        // already in the room: the connected row wins.
        const knownUserIds = new Set(participants.map((p) => p.userId));
        // Abrupt drops stay as lost placeholders until the grace window ends.
        appendHeldPlaceholders(participants, disconnectGrace.list(), (id) => presence.hasLeft(id));
        for (const hint of presence.liveAnnounced()) {
          if (hint.identity.startsWith('EG_')) continue;
          if (room.remoteParticipants.has(hint.identity) || knownUserIds.has(hint.userId)) continue;
          participants.push({
            identity: hint.identity,
            userId: hint.userId,
            isLocal: false,
            micOn: false,
            cameraOn: false,
            screenSharing: false,
            screenShareAudioOn: false,
            isSpeaking: false,
            handRaised: false,
          });
          knownUserIds.add(hint.userId);
        }
        return {
          connection,
          participants,
          reactions: [...reactions],
          mutedByHost,
          disconnectReason,
          isRecording,
          reconnectEpoch, connectionId: room.localParticipant.sid || undefined,
        };
      }

      let snapshot: MediaSessionSnapshot = buildSnapshot();

      function emit(): void {
        if (!leftByUser) cameraQuality.apply(); // leave() drops the marks: nothing to ask for on the way out
        snapshot = buildSnapshot();
        for (const listener of [...listeners]) {
          listener();
        }
      }

      function clearPresenceTimers(): void {
        clearTimerMap(announcedTimers);
        clearTimerMap(leftTimers);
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

      // The room's own word: `isRecording` follows only once a new connection is complete.
      const shouldSuppress = (): boolean =>
        Boolean(
          options.suppressAutoPublishIfRecording &&
            !(options.isRecordingConsented
              ? options.isRecordingConsented(Boolean(room.isRecording))
              : !room.isRecording)
        );

      const disableLocalMicrophone = async (bestEffort = false): Promise<void> => {
        localMicMuted = true;
        localMicToggleDepth += 1;
        try {
          await room.localParticipant.setMicrophoneEnabled(false);
        } catch (err) {
          localMicMuted = !room.localParticipant.isMicrophoneEnabled;
          if (!bestEffort) throw err;
        } finally {
          localMicToggleDepth -= 1;
        }
      };

      /** Nothing of a device goes out from the step on in which it is turned off, however long that takes. */
      const stopTurnedOff = (): void => { if (stopSending()) queueMicrotask(emit); };
      const stopNow = (turningOff: Promise<unknown>): Promise<unknown> => { stopTurnedOff(); return turningOff; };
      /** A press that fails can leave its device on all the same, so it ends as one that worked. */
      const endPress = async (pressed: Promise<unknown>, turnOff: () => Promise<unknown>): Promise<void> => {
        try {
          await pressed;
        } finally {
          if (shouldSuppress()) await stopNow(turnOff()).catch(() => undefined);
          emit();
        }
      };

      const disableLocalMediaTracks = async (isOff = (_device: 'microphone' | 'camera'): boolean => false): Promise<void> => {
        // Together: a device whose publication is still under way can take seconds to go off.
        await stopNow(Promise.all([
          isOff('microphone') || goingOff.follow('microphone', disableLocalMicrophone(true)),
          isOff('camera') || goingOff.follow('camera', room.localParticipant.setCameraEnabled(false)),
          goingOff.follow('screenShare', disableLocalScreenShare(lk, room.localParticipant, true)),
        ]));
      };

      const joinDevices = createJoinDevices(room, {
        goingOff,
        emptyTurnedOff,
        stopTurnedOff,
        mayOpen: () => !shouldSuppress(),
        turnMicrophone: (on) => {
          if (!on) return disableLocalMicrophone(true);
          localMicMuted = false;
          mutedByHost = false;
          return room.localParticipant.setMicrophoneEnabled(true);
        },
        onMicrophoneMuted: () => { mutedByHost = true; emit(); },
      });

      const reconnect = createReconnectDecision({
        kept,
        mayPublish: () =>
          options.isRecordingConsented
            ? options.isRecordingConsented(isRecording, true)
            : !(isRecording && options.suppressAutoPublishIfRecording),
        turnDevicesOff: () => disableLocalMediaTracks(),
        onBack: () => handleReconnected(),
        report: () => { reconnectEpoch += 1; emit(); },
      });

      // A dead link carries no quality update, so your own lost mark comes from your own
      // state: the room reconnecting, or the transport monitor below seeing ICE go silent.
      const markLocalLost = (): void => {
        if (leaving || leftByUser) return;
        localLinkDown = true;
        qualityTracker.observe(room.localParticipant.identity, 'lost');
      };

      // The client reports quality only on a change, so a dropped mark is rebuilt from its last value.
      // Not your own `lost`: your link is up by now, and a change away from it arrives as an event.
      const feedLastQuality = (p: AnyParticipant): void => {
        if (p === room.localParticipant && p.connectionQuality === 'lost') return;
        qualityTracker.observeParticipant(p.connectionQuality, p, lk.ParticipantKind?.EGRESS);
      };

      const linkMonitor = createLocalLinkMonitor({
        transports: () => liveKitTransports(room),
        onDown: () => markLocalLost(),
        onUp: () => {
          localLinkDown = false;
          qualityTracker.clear(room.localParticipant.identity);
          feedLastQuality(room.localParticipant);
        },
      });

      const handleReconnected = (): void => {
        if (leaving || leftByUser) return;
        localLinkDown = false;
        qualityTracker.clearAll();
        [room.localParticipant, ...room.remoteParticipants.values()].forEach(feedLastQuality);
        isRecording = Boolean(room.isRecording);
        resyncRaisedHandsOnReconnect(room.localParticipant, options.identity, handRaisedByIdentity);
        emit();
        reconnect.decide();
      };

      room.on(lk.RoomEvent.ConnectionStateChanged, (state) => {
        connection = mapConnectionState(lk, state);
        const isFull = state === lk.ConnectionState.Reconnecting;
        if (isFull || state === lk.ConnectionState.SignalReconnecting) {
          reconnect.begin(isFull);
          markLocalLost();
        } else if (state === lk.ConnectionState.Connected) {
          reconnect.expectBack();
        }
        // In this order: the page notes what was on at the cut before it is asked and before anything goes off.
        // A second restart during the same cut changes no state: until the decision no track goes out (keptTracks.ts).
        emit();
        if (isFull && !leftByUser) reconnect.turnOffIfDue();
      });

      room.on(lk.RoomEvent.ConnectionQualityChanged, (quality, participant) => {
        // While your own link is down a buffered poor/good cannot overwrite your lost mark.
        const locallyDown = localLinkDown && participant.identity === room.localParticipant.identity;
        if (locallyDown && quality !== 'lost') return;
        qualityTracker.observeParticipant(quality, participant, lk.ParticipantKind?.EGRESS);
      });

      room.on(lk.RoomEvent.Disconnected, (reason) => {
        stopPageLeave();
        reconnect.end();
        // Disconnected state first (clear, not dispose: the room may connect again), so clearing emits no still-connected snapshot.
        connection = 'disconnected';
        disconnectReason = mapDisconnectReason(lk, reason, leftByUser);
        presence.clear();
        qualityTracker.clearAll();
        disconnectGrace.clearAll();
        linkMonitor.stop();
        clearPresenceTimers();
        emit();
      });

      const reconnectingEvent = (lk.RoomEvent as Partial<typeof lk.RoomEvent>).Reconnecting;
      if (reconnectingEvent) {
        room.on(reconnectingEvent, () => {
          reconnect.begin(true);
          markLocalLost();
          emit();
        });
      }

      const recordingStatusEvent = (lk.RoomEvent as Partial<typeof lk.RoomEvent>).RecordingStatusChanged;
      if (recordingStatusEvent) {
        room.on(recordingStatusEvent, (recording: boolean) => {
          isRecording = Boolean(recording);
          joinDevices.recordingChanged();
          emit();
        });
      }

      room.on(lk.RoomEvent.ParticipantConnected, (participant) => {
        if (isRecorderParticipant(lk, participant)) return;
        disconnectGrace.release(participant.identity);
        disconnectGrace.releaseForUser(resolveUserId(participant.identity, participant.metadata));
        qualityTracker.clear(participant.identity);
        // The server's own update supersedes both hints; a rejoined guest whose joined packet was
        // lost must not stay hidden behind a stale left mark for the rest of its ttl.
        presence.forgetAnnounced(participant.identity);
        presence.forgetLeft(participant.identity);
        cancelExpiringTimer(announcedTimers, participant.identity);
        cancelExpiringTimer(leftTimers, participant.identity);
        // Kept for a joiner whose page does not ask.
        if (handRaisedByIdentity.has(options.identity)) sendRaisedHand(room.localParticipant, participant.identity);
        emit();
      });

      room.on(lk.RoomEvent.Reconnected, handleReconnected);

      room.on(lk.RoomEvent.ParticipantDisconnected, (participant, disconnectReason) => {
        if (isRecorderParticipant(lk, participant)) return;
        const keepOnStage = shouldHoldDisconnectedParticipant(
          lk, participant, disconnectReason, room.remoteParticipants.values(), presence.hasLeft(participant.identity)
        );
        if (keepOnStage) disconnectGrace.hold(participant.identity);
        else disconnectGrace.release(participant.identity);
        qualityTracker.clear(participant.identity);
        presence.forget(participant.identity);
        cancelExpiringTimer(announcedTimers, participant.identity);
        cancelExpiringTimer(leftTimers, participant.identity);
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
      const bindings = new Set<TrackBinding>();

      for (const eventName of refreshEvents) {
        room.on(eventName, () => {
          for (const binding of bindings) rebindTrackBinding(lk, room, binding);
          emit();
        });
      }

      room.on(
        lk.RoomEvent.DataReceived,
        (payload, participant, _kind, topic, _encryptionType, participantIdentity) => {
          handleRoomDataReceived({
            lk,
            room,
            presence,
            announcedTimers,
            leftTimers,
            handRaisedByIdentity,
            resolveParticipant: options.resolveParticipant,
            pushReaction,
            emit,
            payload,
            participant,
            topic,
            participantIdentity,
          });
        }
      );

      await room.connect(options.serverUrl, options.token);
      localLinkDown = false;
      linkMonitor.start();
      stopPageLeave = disconnectOnPageHide(room);
      connection = mapConnectionState(lk, room.state ?? lk.ConnectionState.Connected);
      isRecording = Boolean(room.isRecording);

      // Announce before enabling devices: a guest with both off would otherwise reach the host
      // only on the server's 3 s batched update. Fire and forget so a slow send cannot delay tracks.
      // The payload names no user: receivers take the user from the sender identity's roster row.
      void room.localParticipant
        .publishData(encoder.encode(JSON.stringify({ state: 'joined' })), {
          reliable: true,
          topic: MEDIA_TOPICS.presence,
        })
        .catch(() => {});
      askForRaisedHands(room.localParticipant);

      // A device that is refused or missing stays off in the snapshot, which the UI turns into a notice.
      if (shouldSuppress()) {
        localMicMuted = true;
        if (
          room.localParticipant.isScreenShareEnabled ||
          room.localParticipant.getTrackPublication?.(lk.Track.Source.ScreenShare)?.track ||
          room.localParticipant.getTrackPublication?.(lk.Track.Source.ScreenShareAudio)?.track
        ) {
          await stopNow(disableLocalScreenShare(lk, room.localParticipant, true));
        }
        emit();
      } else {
        await joinDevices.open(options.deviceChoice ?? options);
        if (shouldSuppress()) await disableLocalMediaTracks(joinDevices.isOff);
        emit();
      }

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
            if (shouldSuppress()) {
              localMicMuted = true;
              emit();
              return;
            }
            localMicMuted = false;
            mutedByHost = false;
            return endPress(room.localParticipant.setMicrophoneEnabled(true), () => disableLocalMicrophone(true));
          }
          await disableLocalMicrophone(false).finally(emit);
        },
        async setCamera(on) {
          if (on) {
            if (shouldSuppress()) {
              emit();
              return;
            }
            return endPress(room.localParticipant.setCameraEnabled(true), () => room.localParticipant.setCameraEnabled(false));
          }
          await room.localParticipant.setCameraEnabled(false).finally(emit);
        },
        async setScreenShare(on) {
          if (on) {
            if (shouldSuppress()) {
              emit();
              return;
            }
            return endPress(
              setScreenShareWithAudio(room.localParticipant, lk.AudioPresets.musicStereo, true),
              () => disableLocalScreenShare(lk, room.localParticipant, true)
            );
          }
          await disableLocalScreenShare(lk, room.localParticipant).finally(emit);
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
          rebindTrackBinding(lk, room, binding);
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
        ...sending,
        stopTurnedOff,
        async leave() {
          if (leftByUser) return;
          leftByUser = true;
          leaving = true;
          endSending();
          reconnect.end();
          qualityTracker.dispose();
          disconnectGrace.clearAll();
          linkMonitor.stop();
          clearTimerMap(reactionTimers);
          clearPresenceTimers();
          await sayLeaveGoodbye(room.localParticipant);
          try {
            await room.disconnect();
          } finally {
            stopPageLeave();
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

export type LiveKitClient = typeof import('livekit-client');

/**
 * Loads livekit-client on first use, so it stays out of the main bundle. Every load goes through here:
 * src/api/__tests__/livekitImport.test.ts allows the dynamic import in this file only.
 */
export function loadLiveKitClient(): Promise<LiveKitClient> {
  return import('livekit-client');
}
