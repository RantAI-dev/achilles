import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render } from '@testing-library/react';
import type { MediaParticipantState, MediaSession, MediaTrackSource } from '../../../../api/media/mediaSession';
import { StageAudio } from '../StageAudio';
import { ANA, BUDI, ME, fakeMedia, person, snapshotOf } from './stageFixtures';

afterEach(() => {
  cleanup();
});

/** A session whose snapshot can change after render, so detach on change can be observed. */
function liveMedia(initial: MediaParticipantState[]) {
  let snapshot = snapshotOf(initial);
  const listeners = new Set<() => void>();
  const attached: Array<{ identity: string; source: MediaTrackSource }> = [];
  const detached: Array<{ identity: string; source: MediaTrackSource }> = [];
  const session: MediaSession = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setMicrophone: async () => {},
    setCamera: async () => {},
    setScreenShare: async () => {},
    setHandRaised: async () => {},
    sendReaction: async () => {},
    attach: (identity, source) => {
      attached.push({ identity, source });
      return () => {
        detached.push({ identity, source });
      };
    },
    leave: async () => {},
  };
  return {
    session,
    attached,
    detached,
    set(participants: MediaParticipantState[]) {
      snapshot = snapshotOf(participants);
      act(() => {
        for (const listener of [...listeners]) listener();
      });
    },
  };
}

describe('StageAudio', () => {
  it('renders one audio per remote with the mic on, and attaches the microphone', () => {
    const media = fakeMedia([ME, ANA, BUDI, person('citra', { micOn: false })]);
    const { container } = render(<StageAudio session={media.session} />);
    expect(container.querySelectorAll('audio')).toHaveLength(2);
    expect(media.attached.map((a) => [a.identity, a.source])).toEqual([
      ['ana', 'microphone'],
      ['budi', 'microphone'],
    ]);
  });

  it('plays a remote shared-screen sound while that person microphone is off', () => {
    const sharer = person('ana', { micOn: false, screenSharing: true, screenShareAudioOn: true });
    const media = fakeMedia([ME, sharer]);
    const { container } = render(<StageAudio session={media.session} />);
    expect(container.querySelectorAll('audio')).toHaveLength(1);
    expect(media.attached.map((a) => [a.identity, a.source])).toEqual([['ana', 'screen_share_audio']]);
  });

  it('plays microphone and shared-screen sound in separate elements for one person', () => {
    const sharer = person('ana', { micOn: true, screenSharing: true, screenShareAudioOn: true });
    const media = fakeMedia([ME, sharer]);
    const { container } = render(<StageAudio session={media.session} />);
    expect(container.querySelectorAll('audio')).toHaveLength(2);
    expect(media.attached.map((a) => a.source)).toEqual(['microphone', 'screen_share_audio']);
  });

  it('never plays the local user shared-screen sound', () => {
    const me = person('me', { isLocal: true, screenSharing: true, screenShareAudioOn: true });
    const media = fakeMedia([me]);
    const { container } = render(<StageAudio session={media.session} />);
    expect(container.querySelectorAll('audio')).toHaveLength(0);
    expect(media.attached).toHaveLength(0);
  });

  it('plays no shared-screen sound for a silent share', () => {
    const sharer = person('ana', { micOn: false, screenSharing: true, screenShareAudioOn: false });
    const media = fakeMedia([ME, sharer]);
    const { container } = render(<StageAudio session={media.session} />);
    expect(container.querySelectorAll('audio')).toHaveLength(0);
  });

  it('renders no audio for the local user', () => {
    const media = fakeMedia([ME]);
    const { container } = render(<StageAudio session={media.session} />);
    expect(container.querySelectorAll('audio')).toHaveLength(0);
  });

  it('detaches the shared-screen sound when it turns off', () => {
    const media = liveMedia([
      ME,
      person('ana', { micOn: false, screenSharing: true, screenShareAudioOn: true }),
    ]);
    const { container } = render(<StageAudio session={media.session} />);
    expect(container.querySelectorAll('audio')).toHaveLength(1);

    media.set([ME, person('ana', { micOn: false, screenSharing: true, screenShareAudioOn: false })]);
    expect(container.querySelectorAll('audio')).toHaveLength(0);
    expect(media.detached).toEqual([{ identity: 'ana', source: 'screen_share_audio' }]);
  });

  it('detaches the shared-screen sound when the sharer leaves', () => {
    const media = liveMedia([
      ME,
      person('ana', { micOn: false, screenSharing: true, screenShareAudioOn: true }),
    ]);
    const { container } = render(<StageAudio session={media.session} />);
    expect(container.querySelectorAll('audio')).toHaveLength(1);

    media.set([ME]);
    expect(container.querySelectorAll('audio')).toHaveLength(0);
    expect(media.detached).toEqual([{ identity: 'ana', source: 'screen_share_audio' }]);
  });

  it('renders nothing without a session', () => {
    const { container } = render(<StageAudio session={null} />);
    expect(container.innerHTML).toBe('');
  });
});
