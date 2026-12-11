import type { MeetingDetail } from '../../../api/clients/meetings';

// Rejected rows are dropped: a kicked client may still hold an unexpired token and announce
// itself as if it were still invited.
export function participantUserIdForIdentity(
  meeting: Pick<MeetingDetail, 'participants'> | null | undefined,
  identity: string
): string | null {
  const participant = meeting?.participants.find((p) => p.participantId === identity);
  if (!participant || participant.admissionState === 'rejected') return null;
  return participant.userId;
}
