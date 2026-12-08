import type { CallEndReason, CallSnapshot } from '../../api/clients/calls';

/** m:ss, or h:mm:ss from one hour up. */
export function formatCallDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}

function answeredDuration(call: Pick<CallSnapshot, 'answeredAt' | 'endedAt'>): number | null {
  if (!call.answeredAt || !call.endedAt) return null;
  const ms = Date.parse(call.endedAt) - Date.parse(call.answeredAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** The last line of a call in the overlay. The duration counts from answer to end. */
export function callEndedLine(
  call: Pick<CallSnapshot, 'answeredAt' | 'endedAt'>,
  reason: CallEndReason | null
): string {
  switch (reason) {
    case 'completed': {
      const ms = answeredDuration(call);
      return ms === null ? 'Call ended' : `Call ended · ${formatCallDuration(ms)}`;
    }
    case 'missed':
      return 'No answer';
    case 'declined':
      return 'Declined';
    case 'cancelled':
      return 'Cancelled';
    case 'max_duration':
      return 'Call ended · time limit reached';
    case 'conversation_closed':
      return 'Call ended · conversation closed';
    default:
      return 'Call ended';
  }
}
