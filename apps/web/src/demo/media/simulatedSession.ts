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
import type { HostActionEvent, MeetingRosterSource } from './rosterSource';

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

      const remoteInvitees = roster
        .invitees(options.meetingId)
        .filter((inv) => inv.userId !== options.userId);

      let participants: MediaParticipantState[] = [
        {
          identity: options.identity,
          userId: options.userId,
          isLocal: true,
          micOn: options.micOn,
          cameraOn: options.cameraOn,
          screenSharing: false,
          isSpeaking: false,
          handRaised: false,
        },
        ...remoteInvitees.map((inv) => remoteParticipant(inv.userId)),
      ];

      if (options.cameraOn) {
        cameraStream = await tryGetUserVideo();
      }
      // The simulated remotes are on the stage too, so the participant list should show them connected.
      for (const p of participants) roster.markConnected(options.meetingId, p.userId, true);

      let snapshot: MediaSessionSnapshot = {
        connection,
        participants: participants.map((p) => ({ ...p })),
        reactions: [],
        mutedByHost,
        disconnectReason,
      };

      function emit(): void {
        snapshot = {
          connection,
          participants: participants.map((p) => ({ ...p })),
          reactions: [...reactions],
          mutedByHost,
          disconnectReason,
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

      // A callee admitted after connect (they answer later) joins the stage as well.
      function syncJoined(): void {
        if (closed) return;
        const known = new Set(participants.map((p) => p.userId));
        const joined = roster.invitees(options.meetingId).filter((inv) => !known.has(inv.userId));
        if (joined.length === 0) return;
        participants = [...participants, ...joined.map((inv) => remoteParticipant(inv.userId))];
        for (const inv of joined) roster.markConnected(options.meetingId, inv.userId, true);
        emit();
      }
      const unsubscribeRoster = roster.onRosterChange?.(options.meetingId, syncJoined) ?? (() => {});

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
