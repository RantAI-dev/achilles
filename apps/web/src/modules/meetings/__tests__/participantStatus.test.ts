import { describe, expect, it } from 'bun:test';
import { participantStatusLabel, preJoinParticipantCount } from '../state/participantStatus';

const base = { closed: false, live: true, isParticipantHost: false, inRoom: false, seenInRoom: false };

describe('participantStatusLabel', () => {
  it('shows no label for a closed meeting, whatever the presence', () => {
    expect(participantStatusLabel({ ...base, closed: true, live: false, inRoom: true })).toBeNull();
    expect(participantStatusLabel({ ...base, closed: true, live: false, isParticipantHost: true })).toBeNull();
    expect(participantStatusLabel({ ...base, closed: true, live: false, seenInRoom: true })).toBeNull();
  });

  it('reads someone in the room as Connected', () => {
    expect(participantStatusLabel({ ...base, inRoom: true })).toBe('Connected');
    expect(participantStatusLabel({ ...base, inRoom: true, isParticipantHost: true })).toBe('Connected');
  });

  it('reads someone seen in a live meeting and now gone as Left', () => {
    expect(participantStatusLabel({ ...base, seenInRoom: true })).toBe('Left');
    expect(participantStatusLabel({ ...base, seenInRoom: true, isParticipantHost: true })).toBe('Left');
  });

  it('reads someone not yet seen as Invited, or Not joined for the host', () => {
    expect(participantStatusLabel(base)).toBe('Invited');
    expect(participantStatusLabel({ ...base, isParticipantHost: true })).toBe('Not joined');
  });

  it('never reads Left outside a live meeting', () => {
    expect(participantStatusLabel({ ...base, live: false, seenInRoom: true })).toBe('Invited');
    expect(
      participantStatusLabel({ ...base, live: false, seenInRoom: true, isParticipantHost: true })
    ).toBe('Not joined');
  });
});

describe('preJoinParticipantCount', () => {
  const participants = [
    { admissionState: 'admitted', isConnected: true },
    { admissionState: 'admitted', isConnected: true },
    { admissionState: 'admitted', isConnected: false },
  ];

  it('counts who is in a live meeting, not everyone invited', () => {
    expect(preJoinParticipantCount({ status: 'live', participants })).toBe(2);
  });

  it('counts everyone not rejected outside a live meeting', () => {
    expect(preJoinParticipantCount({ status: 'idle', participants })).toBe(3);
    expect(preJoinParticipantCount({ status: 'ended', participants })).toBe(3);
    expect(
      preJoinParticipantCount({
        status: 'idle',
        participants: [...participants, { admissionState: 'rejected', isConnected: false }],
      })
    ).toBe(3);
  });
});
