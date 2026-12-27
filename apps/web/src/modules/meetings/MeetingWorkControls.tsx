import React, { useMemo, useState } from 'react';
import { Check, Link2, PlusCircle } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { Button } from '../../components/ui/button';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { formatTaskDueDate } from '../../lib/taskDates';
import { getTimezoneIana } from '../../lib/schedule';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import type { MeetingActionItem, UserProfile } from '../../types/achilles';
import { useCalendarTodayIso } from '../calendar/useCalendarTodayIso';
import { useServerNavigation } from '../tasks/serverWork/navigation';
import { makeMeetingActionSource, openWorkItem } from '../tasks/workCommands/sourceRefs';
import { useSourceWorkController } from '../tasks/workCommands/useSourceWork';
import { WorkBacklinks } from '../tasks/workCommands/WorkBacklinks';

interface MeetingActionWorkProps {
  meetingId: string;
  meetingTitle: string;
  projectId?: string;
  action: MeetingActionItem;
  isGuest: boolean;
  pushed: boolean;
  onPushed: () => void;
  getUserById: (id: string) => UserProfile;
}

/**
 * One meeting action item's follow-up controls: existing one-click push, previewed Create work,
 * Link existing work and the visible Work backlinks. Links store references, never copied notes.
 */
export const MeetingActionWork: React.FC<MeetingActionWorkProps> = ({
  meetingId,
  meetingTitle,
  projectId,
  action,
  isGuest,
  pushed,
  onPushed,
  getUserById,
}) => {
  const app = useAchilles();
  const access = useAccess();
  const navigation = useServerNavigation();
  const apiMode = access.route('tasks') === 'api';
  const primaryIanaTz = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const zoneTodayIso = useCalendarTodayIso(primaryIanaTz);
  const source = useMemo(
    () => makeMeetingActionSource(meetingId, meetingTitle, action.id),
    [meetingId, meetingTitle, action.id]
  );
  const defaultAssigneeId = apiMode
    ? action.assigneeId || app.currentUser.id
    : app.users.some((user) => user.id === action.assigneeId)
      ? action.assigneeId
      : app.currentUser.id;
  const controller = useSourceWorkController({
    source,
    sourceHint:
      'Only a link is kept. Transcript, decisions and raw meeting notes are not copied into the work item.',
    defaultTitle: action.title,
    defaultProjectId: projectId ?? null,
    defaultAssigneeId,
    defaultDueDate: action.dueDate || null,
    defaultPriority: 'medium',
    restrictGuest: isGuest,
    onCreated: onPushed,
  });
  const [pushError, setPushError] = useState<string | null>(null);
  const [pushing, setPushing] = useState(false);
  const pic = getUserById(action.assigneeId);
  const hasOrigin = controller.links.some((row) => row.relation === 'origin');
  const isPushed = pushed || hasOrigin;
  const openItem = (itemId: string) => {
    if (apiMode) {
      navigation.open({ kind: 'item', id: itemId });
      return;
    }
    openWorkItem(app, itemId);
  };

  const meta = (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
      <UserAvatar user={pic} size="xs" />
      <span>{pic.name.split(' ')[0]}</span>
      <span>·</span>
      <span>{formatTaskDueDate(action.dueDate, apiMode ? { todayIso: zoneTodayIso } : undefined)}</span>
    </div>
  );

  if (isGuest || !controller.visible) {
    return <div className="flex items-center justify-between gap-2">{meta}</div>;
  }

  const pushToTasks = async () => {
    if (isPushed) {
      app.showToast('Already in Work', 'This meeting action already created a work item.', 'info');
      return;
    }
    if (pushing) return;
    setPushing(true);
    try {
      const result = await controller.createDirect();
      if (result.ok) {
        setPushError(null);
        onPushed();
      } else {
        setPushError(result.error ?? 'Could not create work from this action item.');
      }
    } finally {
      setPushing(false);
    }
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {meta}
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="outline"
            size="sm"
            disabled={pushing}
            onClick={() => void pushToTasks()}
            className={
              isPushed
                ? 'h-8 border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/15 max-sm:h-11'
                : 'h-8 max-sm:h-11'
            }
          >
            {isPushed ? <Check className="h-3.5 w-3.5" /> : <PlusCircle className="h-3.5 w-3.5" />}
            {isPushed ? 'Pushed to Tasks' : 'Push to Tasks'}
          </Button>
          <Button
            variant="default"
            size="sm"
            disabled={!controller.available}
            title={controller.disabledReason ?? undefined}
            onClick={controller.openCreate}
            className="h-8 max-sm:h-11"
          >
            Create work
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!controller.available}
            title={controller.disabledReason ?? undefined}
            onClick={controller.openLink}
            className="h-8 max-sm:h-11"
          >
            <Link2 className="h-3.5 w-3.5" />
            Link existing work
          </Button>
        </div>
      </div>
      {controller.disabledReason && (
        <p role="status" className="text-[11px] text-muted-foreground">
          {controller.disabledReason}
        </p>
      )}
      {pushError && (
        <p role="alert" className="text-xs text-destructive">
          {pushError}
        </p>
      )}
      <WorkBacklinks
        links={controller.links}
        onOpen={openItem}
        onUnlink={(linkId) => {
          void controller.unlink(linkId);
        }}
        variant="list"
        emptyText="No linked work yet."
      />
      {controller.dialogs}
    </div>
  );
};
