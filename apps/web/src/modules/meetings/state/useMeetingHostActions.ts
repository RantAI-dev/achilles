import { useCallback } from 'react';
import type { MeetingDetail } from '../../../api/clients/meetings';
import {
  useAdmitParticipant,
  useDenyParticipant,
  useEndMeeting,
  useKickParticipant,
  useMuteAllParticipants,
  useMuteParticipant,
  usePatchMeeting,
} from '../../../api/queries/useMeetings';
import type { MeetingHostActions } from '../HostMenu';

type HostMeeting = Pick<MeetingDetail, 'id' | 'isLocked' | 'isLobbyEnabled' | 'isChatEnabled'>;

export interface UseMeetingHostActionsResult {
  hostActions: MeetingHostActions;
  isHostBusy: boolean;
  onAdmit: (userId: string) => void;
  onDeny: (userId: string) => void;
  onMute: (userId: string) => void;
  onRemove: (userId: string) => void;
}

/**
 * The host mutations behind the host menu and the participants panel. Every action reports a
 * plain toast on failure; the meeting id is read at call time, so the callbacks stay valid
 * while the open meeting changes.
 */
export function useMeetingHostActions(
  meeting: HostMeeting | undefined,
  showToast: (title: string, description?: string, tone?: 'info' | 'success' | 'ai') => void
): UseMeetingHostActionsResult {
  const patchMeeting = usePatchMeeting();
  const admitParticipant = useAdmitParticipant();
  const denyParticipant = useDenyParticipant();
  const kickParticipant = useKickParticipant();
  const muteParticipant = useMuteParticipant();
  const muteAllParticipants = useMuteAllParticipants();
  const endMeeting = useEndMeeting();

  const meetingId = meeting?.id;

  const runHostAction = useCallback(
    async (fn: () => Promise<unknown>, fallbackMessage: string) => {
      try {
        await fn();
      } catch {
        showToast('Action failed', fallbackMessage, 'info');
      }
    },
    [showToast]
  );

  const isHostBusy =
    patchMeeting.isPending ||
    admitParticipant.isPending ||
    denyParticipant.isPending ||
    kickParticipant.isPending ||
    muteParticipant.isPending ||
    muteAllParticipants.isPending ||
    endMeeting.isPending;

  const onAdmit = useCallback(
    (userId: string) => {
      if (!meetingId) return;
      void runHostAction(
        () => admitParticipant.mutateAsync({ id: meetingId, userId }),
        'Could not admit this participant.'
      );
    },
    [admitParticipant, meetingId, runHostAction]
  );
  const onDeny = useCallback(
    (userId: string) => {
      if (!meetingId) return;
      void runHostAction(
        () => denyParticipant.mutateAsync({ id: meetingId, userId }),
        'Could not deny this participant.'
      );
    },
    [denyParticipant, meetingId, runHostAction]
  );
  const onMute = useCallback(
    (userId: string) => {
      if (!meetingId) return;
      void runHostAction(
        () => muteParticipant.mutateAsync({ id: meetingId, userId }),
        'Could not mute this participant.'
      );
    },
    [meetingId, muteParticipant, runHostAction]
  );
  const onRemove = useCallback(
    (userId: string) => {
      if (!meetingId) return;
      void runHostAction(
        () => kickParticipant.mutateAsync({ id: meetingId, userId }),
        'Could not remove this participant.'
      );
    },
    [kickParticipant, meetingId, runHostAction]
  );

  const hostActions: MeetingHostActions = {
    isBusy: isHostBusy,
    onToggleLock: () =>
      meetingId &&
      void runHostAction(
        () => patchMeeting.mutateAsync({ id: meetingId, patch: { isLocked: !meeting.isLocked } }),
        'Could not update the meeting lock setting.'
      ),
    onToggleLobby: () =>
      meetingId &&
      void runHostAction(
        () =>
          patchMeeting.mutateAsync({
            id: meetingId,
            patch: { isLobbyEnabled: !meeting.isLobbyEnabled },
          }),
        'Could not update the lobby setting.'
      ),
    onToggleChat: () =>
      meetingId &&
      void runHostAction(
        () =>
          patchMeeting.mutateAsync({
            id: meetingId,
            patch: { isChatEnabled: !meeting.isChatEnabled },
          }),
        'Could not update the chat setting.'
      ),
    onMuteAll: () =>
      meetingId &&
      void runHostAction(
        () => muteAllParticipants.mutateAsync(meetingId),
        'Could not mute everyone.'
      ),
    onEndForAll: () =>
      meetingId &&
      void runHostAction(() => endMeeting.mutateAsync(meetingId), 'Could not end this meeting.'),
  };

  return { hostActions, isHostBusy, onAdmit, onDeny, onMute, onRemove };
}
