/**
 * Picture and sound of one share belong together. Once the picture has gone for good, because its window was closed or
 * it did not come back on a new connection, the sound stops too: the share button says "off" by then, so the person
 * could not end the sound.
 */
interface ShareTrack {
  source: string;
}

export function createSharePair<Track extends ShareTrack>(stopSound: (sound: Track) => void) {
  let picture: Track | null = null;
  let sound: Track | null = null;
  return {
    /** Called for every track that is about to go out. */
    follow(track: Track): void {
      if (track.source === 'screen_share') picture = track;
      if (track.source === 'screen_share_audio') sound = track;
    },
    /** This track goes out no more. Safe to call twice, and for any track. */
    gone(track: unknown): void {
      if (picture === null || track !== picture) return;
      const left = sound;
      picture = null;
      sound = null;
      if (left) stopSound(left);
    },
  };
}
