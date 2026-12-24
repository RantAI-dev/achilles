import type { ShownConnectionQuality } from './connectionQuality';

export interface CameraPublication<Quality> {
  source: string;
  /** What was last asked for; the client reports HIGH until something was. */
  readonly videoQuality?: unknown;
  setVideoQuality(quality: Quality): void;
}

export interface CameraRoom<Quality> {
  remoteParticipants: {
    values(): Iterable<{ trackPublications?: { values(): Iterable<CameraPublication<Quality>> } }>;
  };
}

/**
 * Saves download on a weak link: while your own connection is marked, every remote camera is asked
 * for in low quality. Shared screens stay as they are, since their text would become unreadable.
 * `apply` is safe to call after any change: it sends only what differs from the last request.
 */
export function createCameraQualityRule<Quality>(
  lk: { Track: { Source: { Camera: string } }; VideoQuality: { LOW: Quality; HIGH: Quality } },
  room: CameraRoom<Quality>,
  ownQuality: () => ShownConnectionQuality | undefined
): { apply(): void } {
  return {
    apply() {
      const poor = ownQuality() !== undefined;
      for (const participant of room.remoteParticipants.values()) {
        for (const publication of participant.trackPublications?.values() ?? []) {
          if (publication.source !== lk.Track.Source.Camera) continue;
          const wanted = poor ? lk.VideoQuality.LOW : lk.VideoQuality.HIGH;
          if ((publication.videoQuality ?? lk.VideoQuality.HIGH) !== wanted) {
            publication.setVideoQuality(wanted);
          }
        }
      }
    },
  };
}
