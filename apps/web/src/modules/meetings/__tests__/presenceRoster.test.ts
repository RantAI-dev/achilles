import { describe, expect, it } from 'bun:test';
import type { MeetingParticipant } from '../../../api/clients/meetings';
import { participantUserIdForIdentity } from '../state/presenceRoster';

function seat(
  participantId: string,
  userId: string,
  admissionState: MeetingParticipant['admissionState'],
  role: MeetingParticipant['role'] = 'participant'
): MeetingParticipant {
  return { participantId, userId, admissionState, role, isConnected: false };
}

describe('participantUserIdForIdentity', () => {
  it('maps an admitted participant identity to its userId', () => {
    const roster = { participants: [seat('p-alice', 'user-alice', 'admitted')] };
    expect(participantUserIdForIdentity(roster, 'p-alice')).toBe('user-alice');
  });

  it('maps the host identity', () => {
    const roster = { participants: [seat('p-host', 'user-host', 'admitted', 'host')] };
    expect(participantUserIdForIdentity(roster, 'p-host')).toBe('user-host');
  });

  it('maps a pending or waiting participant identity', () => {
    const roster = {
      participants: [seat('p-pending', 'user-pending', 'pending'), seat('p-waiting', 'user-waiting', 'waiting')],
    };
    expect(participantUserIdForIdentity(roster, 'p-pending')).toBe('user-pending');
    expect(participantUserIdForIdentity(roster, 'p-waiting')).toBe('user-waiting');
  });

  it('maps a rejected participant identity to null', () => {
    const roster = { participants: [seat('p-kicked', 'user-kicked', 'rejected')] };
    expect(participantUserIdForIdentity(roster, 'p-kicked')).toBeNull();
  });

  it('maps an unknown identity to null', () => {
    const roster = { participants: [seat('p-alice', 'user-alice', 'admitted')] };
    expect(participantUserIdForIdentity(roster, 'p-stranger')).toBeNull();
  });

  it('maps to null when the meeting is null or undefined', () => {
    expect(participantUserIdForIdentity(null, 'p-alice')).toBeNull();
    expect(participantUserIdForIdentity(undefined, 'p-alice')).toBeNull();
  });
});
