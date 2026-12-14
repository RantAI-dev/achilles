import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import usersFixture from '../../../demo/fixtures/users.json';
import type { UserProfile } from '../../../types/achilles';
import type { CallBarState } from '../CallControls';

export const ME_ID = usersFixture[0].id;
export const OTHER_ID = usersFixture[1].id;

/** Profiles from the seed roster; any other id falls back to the first one. */
export function userOf(userId: string): UserProfile {
  return (usersFixture.find((u) => u.id === userId) ?? usersFixture[0]) as unknown as UserProfile;
}

export function twoPeopleSnapshot(): MediaSessionSnapshot {
  return {
    connection: 'connected',
    participants: [
      { identity: 'me', userId: ME_ID, isLocal: true, micOn: true, cameraOn: false, screenSharing: false, screenShareAudioOn: false, isSpeaking: false, handRaised: false },
      { identity: 'other', userId: OTHER_ID, isLocal: false, micOn: true, cameraOn: false, screenSharing: false, screenShareAudioOn: false, isSpeaking: false, handRaised: false },
    ],
    reactions: [],
    mutedByHost: false,
    disconnectReason: null,
  };
}

/** A media session whose calls can be made to fail. Every call is recorded in `calls`. */
export function fakeMediaSession(over: Partial<MediaSession> = {}): MediaSession & { calls: string[] } {
  const calls: string[] = [];
  const snapshot = twoPeopleSnapshot();
  return {
    calls,
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    setMicrophone: async (on) => {
      calls.push(`mic:${on}`);
    },
    setCamera: async (on) => {
      calls.push(`camera:${on}`);
    },
    setScreenShare: async (on) => {
      calls.push(`share:${on}`);
    },
    setHandRaised: async () => {},
    sendReaction: async (reaction) => {
      calls.push(`react:${reaction}`);
    },
    attach: () => () => {},
    leave: async () => {},
    ...over,
  };
}

/** A callback that counts its calls, so tests need no mock library in this shared fixture. */
export type Recorder<A extends unknown[] = []> = ((...args: A) => void) & { calls: A[] };
export function recorder<A extends unknown[] = []>(): Recorder<A> {
  const calls: A[] = [];
  const fn = ((...args: A) => {
    calls.push(args);
  }) as Recorder<A>;
  fn.calls = calls;
  return fn;
}

/** The bar's callbacks as recorders; `media` is the session they act on. */
export function barOf(media: MediaSession, over: Partial<CallBarState> = {}): CallBarState {
  return {
    media,
    videoCall: true,
    micOn: true,
    camOn: false,
    sharing: false,
    notice: null,
    onError: recorder<[string]>(),
    onToggleMic: recorder(),
    onToggleCamera: recorder(),
    onToggleShare: recorder(),
    onReact: recorder(),
    onHangUp: recorder(),
    ...over,
  };
}
