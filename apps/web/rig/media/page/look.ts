import type { Participant, Room } from 'livekit-client';
import type { Commands, PersonView } from '../driver/protocol.ts';
import { sourceOf } from './sources.ts';

const viewOf = (person: Participant): PersonView => ({
  identity: person.identity,
  sid: person.sid,
  tracks: [...person.trackPublications.values()].map((track) => ({
    source: sourceOf(track.source),
    sid: track.trackSid,
    muted: track.isMuted,
  })),
});

export const lookAt = (room: Room): Commands['look']['gives'] => ({
  state: room.state,
  recording: room.isRecording,
  me: viewOf(room.localParticipant),
  others: [...room.remoteParticipants.values()].map(viewOf),
});
