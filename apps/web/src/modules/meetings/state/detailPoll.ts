import type { MeetingDetail } from '../../../api/clients/meetings';
import type { MeetingSessionPhase } from './useMeetingSession';

/**
 * How often the open meeting's detail refreshes (plan decision 8). There is no realtime event for
 * the lobby or for presence, which LiveKit webhooks write, so the screen polls.
 */
export function detailPollMs(
  detail: MeetingDetail | undefined,
  phase: MeetingSessionPhase,
  isHost: boolean
): number | false {
  if (phase === 'waiting') return 3000;
  if (!detail || detail.status === 'ended') return false;
  if (isHost && detail.isLobbyEnabled) return 3000;
  if (isHost && detail.status === 'live') return 5000;
  if (phase === 'connected') return 5000;
  return false;
}
