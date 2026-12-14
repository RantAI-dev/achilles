import type { MeetingDetail } from '../../../api/clients/meetings';
import type { MeetingSessionPhase } from './useMeetingSession';

/**
 * How often the open meeting's detail refreshes (plan decision 8). There is no realtime event for
 * the lobby or for presence, which LiveKit webhooks write, so the screen polls.
 *
 * A mutable config object, not constants: tests lower the fast cadence so lobby flows can run
 * without real 3 s waits, and restore it afterwards.
 */
export const detailPollConfig = { fastMs: 3000, slowMs: 5000 };

export function detailPollMs(
  detail: MeetingDetail | undefined,
  phase: MeetingSessionPhase,
  isHost: boolean
): number | false {
  if (phase === 'waiting') return detailPollConfig.fastMs;
  if (!detail || detail.status === 'ended') return false;
  // A turned-away page polls so a later admission offers Join without a reload, even when no
  // roster frame arrives. The removed phase does not poll: a kick that empties the room ends
  // the meeting, and advancing the detail would flip the removed view to the ended one before
  // the person has read it. Roster frames (sent to every participant row, rejected included)
  // and the reconnect resync still refresh a removed page.
  if (phase === 'declined' || phase === 'not_admitted') {
    return detail.scheduleState === 'expired' ? false : detailPollConfig.fastMs;
  }
  if (isHost && detail.isLobbyEnabled) return detailPollConfig.fastMs;
  if (isHost && detail.status === 'live') return detailPollConfig.slowMs;
  if (phase === 'connected') return detailPollConfig.slowMs;
  return false;
}
