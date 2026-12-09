import { useEffect } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { meetingKeys, useMeetingQueryClient } from '../../../api/queries/meetingKeys';
import { useRuntime, useSessionEpoch } from '../../../api/RuntimeProvider';
import { noopWs } from '../../../api/ws';
import { parseMeetingRosterFrame } from './rosterFrame';

/**
 * Refreshes the meeting detail and the list on each `meeting.roster_changed` frame, so an open page
 * and an invitee outside the Meetings module both see the change. Mounted beside NotificationSyncBridge.
 */
export function MeetingRosterSync(): null {
  const runtime = useRuntime();
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useMeetingQueryClient();
  const ws = runtime.ws ?? noopWs;
  const allowed = canAccess('meetings');

  useEffect(() => {
    if (!allowed) return;
    return ws.onFrame((frame) => {
      const roster = parseMeetingRosterFrame(frame);
      if (!roster) return;
      void queryClient.invalidateQueries({ queryKey: meetingKeys.detail(epoch, roster.meetingId) });
      void queryClient.invalidateQueries({ queryKey: meetingKeys.list(epoch) });
    });
  }, [allowed, ws, queryClient, epoch]);

  return null;
}
