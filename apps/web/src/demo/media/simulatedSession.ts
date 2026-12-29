import {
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
} from '../../api/media/mediaSession';
import { createSimulatedDevices } from './simulatedDevices';
import type { HostActionEvent, MeetingRosterSource } from './rosterSource';
import { randomUuid } from '../../lib/randomUuid';

const REACTION_TTL_MS = 4000;
const MAX_REACTIONS = 20;
const SPEAKING_INTERVAL_MS = 2500;
const HAND_RAISE_DELAY_MS = 1500;

function stopStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

async function tryGetUserVideo(): Promise<MediaStream | null> {
  try {
    return (await globalThis.navigator?.mediaDevices?.getUserMedia?.({ video: true })) ?? null;
  } catch {
    return null;
  }
}

async function tryGetDisplayVideo(): Promise<MediaStream | null> {
  try {
    return (await globalThis.navigator?.mediaDevices?.getDisplayMedia?.({ video: true })) ?? null;
  } catch {
    return null;
  }
}

function attachPlaceholder(element: HTMLMediaElement, source: MediaTrackSource): () => void {
  element.setAttribute('data-simulated-media', source);
  return () => {
    element.removeAttribute('data-simulated-media');
  };
}

function remoteParticipant(userId: string): MediaParticipantState {
  return {
    identity: userId,
    userId,
    isLocal: false,
    micOn: true,
    cameraOn: false,
    screenSharing: false,
    screenShareAudioOn: false,
    isSpeaking: false,
    handRaised: false,
  };
}

export function createSimulatedAdapter(roster: MeetingRosterSource): MediaSessionAdapter {
  return {
    async connect(options): Promise<MediaSession> {
      const listeners = new Set<() => void>();
      const reactionTimers = new Map<string, ReturnType<typeof setTimeout>>();
      let reactions: MediaReactionEvent[] = [];
      let reactionSeq = 0;
      let connection: MediaConnectionState = 'connected';
      let mutedByHost = false;
      let disconnectReason: MediaDisconnectReason | null = null;
      let closed = false;
      let cameraStream: MediaStream | null = null;
      let screenStream: MediaStream | null = null;
      /** People the host kicked: they stay off the stage even though the roster still admits them. */
      const kicked = new Set<string>();
      let isRecording = roster.isRecording?.(options.meetingId) ?? false;
      const shouldSuppress = (): boolean =>
        Boolean(
          options.suppressAutoPublishIfRecording &&
            !(options.isRecordingConsented
              ? options.isRecordingConsented(isRecording)
              : !isRecording)
        );
      const suppressPublish = shouldSuppress();
      const wanted = options.deviceChoice ?? options;

      const remoteInvitees = roster
        .invitees(options.meetingId)
        .filter((inv) => inv.userId !== options.userId);

      let participants: MediaParticipantState[] = [
        {
          identity: options.identity,
          userId: options.userId,
          isLocal: true,
          micOn: suppressPublish ? false : wanted.micOn,
          cameraOn: suppressPublish ? false : wanted.cameraOn,
          screenSharing: false,
          screenShareAudioOn: false,
          isSpeaking: false,
          handRaised: false,
        },
        ...remoteInvitees.map((inv) => remoteParticipant(inv.userId)),
      ];

      // Subscribe before the camera await: a recording starting while getUserMedia is pending
      // must land in the first snapshot, not be lost before the post-connect subscription exists.
      let snapshotReady = false;
      const unsubscribeRecording =
        roster.onRecordingChange?.(options.meetingId, (next) => {
          if (closed) return;
          isRecording = next;
          if (snapshotReady) emit();
        }) ?? (() => {});

      if (wanted.cameraOn && !suppressPublish) {
        cameraStream = await tryGetUserVideo();
        // The switches can have changed while the browser asked.
        const { micOn, cameraOn } = wanted;
        participants = participants.map((p) => (p.isLocal ? { ...p, micOn, cameraOn } : p));
        if (!cameraOn) {
          stopStream(cameraStream);
          cameraStream = null;
        }
      }
      isRecording = roster.isRecording?.(options.meetingId) ?? isRecording;
      if (shouldSuppress()) {
        stopStream(cameraStream);
        cameraStream = null;
        participants = participants.map((p) => (p.isLocal ? { ...p, micOn: false, cameraOn: false } : p));
      }
      // The simulated remotes are on the stage too, so the participant list should show them connected.
      for (const p of participants) roster.markConnected(options.meetingId, p.userId, true);

      const connectionId = `PA_${randomUuid()}`;
      let snapshot: MediaSessionSnapshot = {
        connectionId,
        connection,
        participants: participants.map((p) => ({ ...p })),
        reactions: [],
        mutedByHost,
        disconnectReason,
        isRecording,
      };
      snapshotReady = true;

      function emit(): void {
        snapshot = {
          connectionId,
          connection,
          participants: participants.map((p) => ({ ...p })),
          reactions: [...reactions],
          mutedByHost,
          disconnectReason,
          isRecording,
        };
        for (const listener of [...listeners]) {
          listener();
        }
      }

      let speakerCursor = 0;
      const speakingTimer = setInterval(() => {
        const remotes = participants.filter((p) => !p.isLocal);
        if (remotes.length === 0) return;
        const target = remotes[speakerCursor % remotes.length];
        speakerCursor += 1;
        participants = participants.map((p) =>
          p.identity === target.identity ? { ...p, isSpeaking: !p.isSpeaking } : { ...p, isSpeaking: false }
        );
        emit();
      }, SPEAKING_INTERVAL_MS);

      const handTimer = setTimeout(() => {
        const firstRemote = participants.find((p) => !p.isLocal);
        if (!firstRemote) return;
        participants = participants.map((p) =>
          p.identity === firstRemote.identity ? { ...p, handRaised: true } : p
        );
        emit();
      }, HAND_RAISE_DELAY_MS);

      function cleanupResources(): void {
        clearInterval(speakingTimer);
        clearTimeout(handTimer);
        for (const timer of reactionTimers.values()) {
          clearTimeout(timer);
        }
        reactionTimers.clear();
        stopStream(cameraStream);
        cameraStream = null;
        stopStream(screenStream);
        screenStream = null;
        unsubscribeHost();
        unsubscribeRoster();
        unsubscribeRecording();
        for (const p of participants) roster.markConnected(options.meetingId, p.userId, false);
      }

      function handleHostAction(event: HostActionEvent): void {
        if (closed) return;
        if (event.kind === 'mute_all') {
          if (event.hostId !== options.userId) mutedByHost = true;
          participants = participants.map((p) => (p.userId === event.hostId ? p : { ...p, micOn: false }));
          emit();
          return;
        }
        if (event.kind === 'mute' && event.userId === options.userId) {
          mutedByHost = true;
          participants = participants.map((p) => (p.isLocal ? { ...p, micOn: false } : p));
          emit();
          return;
        }
        if (event.kind === 'mute' && event.userId) {
          participants = participants.map((p) =>
            p.userId === event.userId ? { ...p, micOn: false } : p
          );
          emit();
          return;
        }
        if (event.kind === 'kick') {
          if (!event.userId || event.userId === options.userId) {
            closed = true;
            connection = 'disconnected';
            disconnectReason = 'removed';
            cleanupResources();
            emit();
            return;
          }
          // The kick changes nothing in the roster's admitted state, so remember it: the next
          // roster change must not put the kicked person back on the stage.
          kicked.add(event.userId);
          participants = participants.filter((p) => p.userId !== event.userId);
          roster.markConnected(options.meetingId, event.userId, false);
          emit();
          return;
        }
        if (event.kind === 'end') {
          closed = true;
          connection = 'disconnected';
          disconnectReason = 'room_closed';
          cleanupResources();
          emit();
        }
      }

      const unsubscribeHost = roster.onHostAction(options.meetingId, handleHostAction);

      // The stage mirrors the roster: a callee admitted after connect (they answer later) joins,
      // and one who left the call or is no longer admitted leaves. A kicked participant stays off.
      function syncJoined(): void {
        if (closed) return;
        const invitees = roster.invitees(options.meetingId);
        const admitted = new Set(invitees.map((inv) => inv.userId));
        // A kick that the roster records (no longer admitted) is over; admitting them again shows them.
        for (const id of [...kicked]) if (!admitted.has(id)) kicked.delete(id);
        const left = participants.some((p) => !p.isLocal && !admitted.has(p.userId));
        const known = new Set(participants.map((p) => p.userId));
        const joined = invitees.filter((inv) => !known.has(inv.userId) && !kicked.has(inv.userId));
        if (!left && joined.length === 0) return;
        if (left) {
          for (const p of participants) {
            if (!p.isLocal && !admitted.has(p.userId)) roster.markConnected(options.meetingId, p.userId, false);
          }
          participants = participants.filter((p) => p.isLocal || admitted.has(p.userId));
        }
        if (joined.length > 0) {
          participants = [...participants, ...joined.map((inv) => remoteParticipant(inv.userId))];
          for (const inv of joined) roster.markConnected(options.meetingId, inv.userId, true);
        }
        emit();
      }
      const unsubscribeRoster = roster.onRosterChange?.(options.meetingId, syncJoined) ?? (() => {});

      const devices = createSimulatedDevices();
      return {
        ...devices,
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        async setMicrophone(on) {
          if (on) {
            mutedByHost = false;
          }
          participants = participants.map((p) => (p.isLocal ? { ...p, micOn: on } : p));
          emit();
        },
        async setCamera(on) {
          if (on) {
            cameraStream = cameraStream ?? (await tryGetUserVideo());
          } else {
            stopStream(cameraStream);
            cameraStream = null;
          }
          participants = participants.map((p) => (p.isLocal ? { ...p, cameraOn: on } : p));
          emit();
        },
        async setScreenShare(on) {
          if (on) {
            screenStream = screenStream ?? (await tryGetDisplayVideo());
          } else {
            stopStream(screenStream);
            screenStream = null;
          }
          participants = participants.map((p) => (p.isLocal ? { ...p, screenSharing: on } : p));
          emit();
        },
        async setHandRaised(raised) {
          participants = participants.map((p) => (p.isLocal ? { ...p, handRaised: raised } : p));
          emit();
        },
        async sendReaction(reaction: MeetingReaction) {
          if (!(MEETING_REACTIONS as readonly string[]).includes(reaction)) {
            return;
          }
          const id = `sim-rxn-${++reactionSeq}`;
          const event: MediaReactionEvent = {
            id,
            identity: options.identity,
            userId: options.userId,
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
        },
        attach(identity, source, element) {
          if (identity === options.identity) {
            const stream =
              source === 'camera' ? cameraStream : source === 'screen_share' ? screenStream : null;
            if (stream) {
              element.srcObject = stream;
              return () => {
                if (element.srcObject === stream) {
                  element.srcObject = null;
                }
              };
            }
          }
          return attachPlaceholder(element, source);
        },
        async leave() {
          if (closed) return;
          closed = true;
          connection = 'disconnected';
          disconnectReason = disconnectReason ?? 'left';
          cleanupResources();
          emit();
        },
      };
    },
  };
}
