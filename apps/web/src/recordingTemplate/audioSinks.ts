import type { RoomLike, TrackLike } from './roomLike';

export interface AudioSinks {
  attachTrack(track: TrackLike): void;
  detachTrack(track: TrackLike): void;
  attachSubscribed(room: RoomLike): void;
  dispose(): void;
}

/** One hidden audio element per subscribed audio track, so the recording hears every microphone. */
export function createAudioSinks(container: HTMLElement): AudioSinks {
  const elements = new Map<TrackLike, HTMLAudioElement>();

  const attachTrack = (track: TrackLike): void => {
    if (track.kind !== 'audio' || elements.has(track)) return;
    const element = container.ownerDocument.createElement('audio');
    element.hidden = true;
    element.autoplay = true;
    container.append(element);
    elements.set(track, element);
    track.attach(element);
  };

  const detachTrack = (track: TrackLike): void => {
    const element = elements.get(track);
    if (!element) return;
    elements.delete(track);
    track.detach(element);
    element.remove();
  };

  return {
    attachTrack,
    detachTrack,
    attachSubscribed(room) {
      for (const participant of room.remoteParticipants.values()) {
        for (const publication of participant.trackPublications.values()) {
          if (publication.isSubscribed && publication.track) attachTrack(publication.track);
        }
      }
    },
    dispose() {
      for (const track of [...elements.keys()]) detachTrack(track);
    },
  };
}
