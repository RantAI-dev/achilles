import type {
  MediaParticipantState,
  MediaReactionEvent,
  MediaSession,
  MediaSessionSnapshot,
  MediaTrackSource,
} from '../../../../api/media/mediaSession';
import type { UserProfile } from '../../../../types/achilles';

export function person(identity: string, extra: Partial<MediaParticipantState> = {}): MediaParticipantState {
  return {
    identity,
    userId: `user-${identity}`,
    isLocal: false,
    micOn: true,
    cameraOn: true,
    screenSharing: false,
    screenShareAudioOn: false,
    isSpeaking: false,
    handRaised: false,
    ...extra,
  };
}

export const ME = person('me', { isLocal: true });
export const ANA = person('ana');
export const BUDI = person('budi');
export const CITRA = person('citra');

const NAMES: Record<string, string> = {
  me: 'Alex Rahman',
  ana: 'Ana Putri',
  budi: 'Budi Santoso',
  citra: 'Citra Lestari',
  dewi: 'Dewi Kusuma',
};

export function userFor(identity: string): UserProfile {
  return {
    id: `user-${identity}`,
    name: NAMES[identity] ?? identity,
    initials: (NAMES[identity] ?? identity).split(' ').map((w) => w[0]).join('').slice(0, 2),
    role: 'Member',
    orgRole: 'member',
    departmentId: 'dept',
    departmentName: 'Engineering',
    email: `${identity}@example.test`,
    timezone: 'Asia/Jakarta',
    workingHours: '09:00-17:00',
    status: 'available',
    avatarColor: '#4f46e5',
  } as UserProfile;
}

export const userOf = (userId: string): UserProfile => userFor(userId.replace(/^user-/, ''));

export function snapshotOf(
  participants: MediaParticipantState[],
  reactions: MediaReactionEvent[] = []
): MediaSessionSnapshot {
  return { connection: 'connected', participants, reactions, mutedByHost: false, disconnectReason: null };
}

export interface FakeMedia {
  session: MediaSession;
  attached: Array<{ identity: string; source: MediaTrackSource; element: HTMLMediaElement }>;
  detached: number;
  screenShare: boolean[];
  leaves: number;
}

/** A MediaSession that records attach calls and nothing else. */
export function fakeMedia(participants: MediaParticipantState[], reactions: MediaReactionEvent[] = []): FakeMedia {
  const snapshot = snapshotOf(participants, reactions);
  const media: FakeMedia = {
    session: null as unknown as MediaSession,
    attached: [],
    detached: 0,
    screenShare: [],
    leaves: 0,
  };
  media.session = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    setMicrophone: async () => {},
    setCamera: async () => {},
    setScreenShare: async (on: boolean) => {
      media.screenShare.push(on);
    },
    setHandRaised: async () => {},
    sendReaction: async () => {},
    attach: (identity, source, element) => {
      media.attached.push({ identity, source, element });
      return () => {
        media.detached += 1;
      };
    },
    leave: async () => {
      media.leaves += 1;
    },
  };
  return media;
}
