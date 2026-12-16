import { EGRESS_PARTICIPANT_KIND, type ParticipantLike, type PublicationLike, type RoomLike, type TrackLike } from './roomLike';

/** Tiles on the page at most. From the tenth participant, the last tile reads "+N" for the rest. */
export const MAX_TILES = 9;

export interface TileFrame {
  identity: string;
  label: string;
  initials: string;
  /** The camera track to show, or null while the camera is off, muted or not subscribed. */
  camera: TrackLike | null;
  speaking: boolean;
}

export interface RecordingFrame {
  screen: { track: TrackLike; label: string } | null;
  tiles: TileFrame[];
  /** The N of the "+N" tile, or 0 when every participant has a tile. */
  overflow: number;
}

export const EMPTY_FRAME: RecordingFrame = { screen: null, tiles: [], overflow: 0 };

export function buildFrame(room: RoomLike, speakerIdentity: string | null): RecordingFrame {
  const people = [...room.remoteParticipants.values()].filter(
    (participant) => participant.kind !== EGRESS_PARTICIPANT_KIND
  );
  const allTiles = people.map((participant) => tileFor(participant, speakerIdentity));
  const overflow = allTiles.length > MAX_TILES ? allTiles.length - (MAX_TILES - 1) : 0;
  return {
    screen: screenShareOf(people),
    tiles: overflow > 0 ? allTiles.slice(0, MAX_TILES - 1) : allTiles,
    overflow,
  };
}

export function labelOf(participant: ParticipantLike): string {
  const name = participant.name?.trim() ?? '';
  return name === '' ? participant.identity : name;
}

/** Initials from the first two words, or the first two letters of a single word. */
export function initialsOf(label: string): string {
  const words = label.split(/[\s._@-]+/u).filter((word) => word.length > 0);
  const letters =
    words.length >= 2
      ? words.slice(0, 2).map((word) => [...word][0] ?? '')
      : [...(words[0] ?? '')].slice(0, 2);
  return letters.join('').toUpperCase() || '?';
}

function tileFor(participant: ParticipantLike, speakerIdentity: string | null): TileFrame {
  const label = labelOf(participant);
  return {
    identity: participant.identity,
    label,
    initials: initialsOf(label),
    camera: shownTrack(participant, 'camera'),
    speaking: speakerIdentity === participant.identity,
  };
}

function screenShareOf(people: ParticipantLike[]): RecordingFrame['screen'] {
  for (const participant of people) {
    const track = shownTrack(participant, 'screen_share');
    if (track) return { track, label: labelOf(participant) };
  }
  return null;
}

/** A track to draw: subscribed, and not muted. A muted camera shows the initials instead. */
function shownTrack(participant: ParticipantLike, source: PublicationLike['source']): TrackLike | null {
  const publication = [...participant.trackPublications.values()].find((item) => item.source === source);
  return publication?.isSubscribed && !publication.isMuted && publication.track ? publication.track : null;
}
