import React from 'react';
import {
  Building2,
  Clock,
  Mail,
  MessageSquare,
  UserPlus,
  Users,
  Video,
} from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { chatNav } from '../chat/state/chatNav';
import { useOpenChatDm } from '../chat/useOpenChatDm';
import { useAchilles } from '../../store/AchillesContext';
import type { DepartmentNode, UserProfile } from '../../types/achilles';
import { Button } from '../../components/ui/button';
import { STATUS_LABELS, UserAvatar } from '../../components/ui/UserAvatar';

interface OrgContactsTabProps {
  isGuest: boolean;
  activeDept: DepartmentNode | undefined;
  deptMembers: UserProfile[];
  search: string;
}

export const OrgContactsTab: React.FC<OrgContactsTabProps> = ({
  isGuest,
  activeDept,
  deptMembers,
  search,
}) => {
  const {
    getUserById,
    openComposeMail,
    setAppMode,
    setActiveModule,
    showToast,
  } = useAchilles();
  const openChatDm = useOpenChatDm();
  const { canAccess } = useAccess();

  const showDepartments = canAccess('contacts.departments');
  const showPresence = canAccess('presence');
  const showCalendar = canAccess('calendar');
  const showChat = canAccess('chat');
  const showMail = canAccess('mail');
  const showMeetings = canAccess('meetings');

  return (
    <>
      {isGuest ? (
        <div className="rounded-lg border border-border bg-card p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-md bg-amber-500/10 border border-amber-500/25 flex items-center justify-center">
              <Users className="h-5 w-5 text-amber-600 dark:text-amber-400" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-foreground">
                Shared Project Collaborators
              </h2>
              <p className="text-xs text-muted-foreground mt-0.5">
                Only workspace members who share a channel, project, or Space with you are visible here.
              </p>
            </div>
          </div>
          <span className="rounded-md bg-amber-500/10 border border-amber-500/25 px-2.5 py-1 text-xs font-medium text-amber-700 dark:text-amber-300">
            External Guest Scope
          </span>
        </div>
      ) : (
        showDepartments &&
        activeDept && (
          <div className="rounded-lg border border-border bg-card p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="h-10 w-10 rounded-md bg-primary/10 border border-primary/20 flex items-center justify-center">
                <Building2 className="h-5 w-5 text-primary" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-foreground">{activeDept.name}</h2>
                <p className="text-xs text-muted-foreground tabular-nums mt-0.5">
                  Department Head:{' '}
                  <strong className="text-foreground">{getUserById(activeDept.headId).name}</strong>{' '}
                  · {activeDept.memberCount} org seats · Calendar-synced presence
                </p>
              </div>
            </div>
            <span className="rounded-md bg-emerald-500/10 border border-emerald-500/25 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
              Synced Team Directory
            </span>
          </div>
        )
      )}

      <div className="rounded-lg border border-border bg-card overflow-hidden">
        <div className="divide-y divide-border">
          {deptMembers.map((member) => {
            const mgr = !isGuest && member.managerId ? getUserById(member.managerId) : null;
            const scheduleText = [member.workingHours, member.timezone].filter(Boolean).join(' · ');
            return (
              <div
                key={member.id}
                className="px-4 py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 hover:bg-muted/35 transition-colors"
              >
                <div className="flex items-start sm:items-center gap-3 min-w-0">
                  <UserAvatar user={member} size="md" showPresence={showPresence} />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="text-sm font-semibold text-foreground">{member.name}</h3>
                      {showPresence && (
                        <span className="rounded border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-muted-foreground">
                          {STATUS_LABELS[member.status]}
                        </span>
                      )}
                      {!isGuest && showDepartments && member.departmentName && (
                        <span className="text-xs text-muted-foreground">
                          {member.departmentName}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {member.role ? <>{member.role} · </> : null}
                      <span className="font-mono">{member.email}</span>
                    </p>
                    {((showCalendar && scheduleText) || mgr) && (
                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                        {showCalendar && scheduleText && (
                          <span className="inline-flex items-center gap-1">
                            <Clock className="h-3.5 w-3.5" />
                            {scheduleText}
                          </span>
                        )}
                        {mgr && (
                          <span>
                            Reports to: <strong className="text-foreground">{mgr.name}</strong>
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {(showChat || showMail || showMeetings) && (
                  <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                    {showChat && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void openChatDm(member.id, 'dm')}
                      >
                        <MessageSquare className="h-3.5 w-3.5" />
                        Message
                      </Button>
                    )}
                    {!isGuest && showChat && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setAppMode('prototype');
                          setActiveModule('chat');
                          chatNav.openGroupDialog([member.id]);
                        }}
                      >
                        <UserPlus className="h-3.5 w-3.5" />
                        <span>New Group Chat</span>
                      </Button>
                    )}
                    {showMail && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => openComposeMail(member.email)}
                      >
                        <Mail className="h-3.5 w-3.5" />
                        Email
                      </Button>
                    )}
                    {showMeetings && (
                      <Button
                        variant="default"
                        size="sm"
                        onClick={() => {
                          setActiveModule('meetings');
                          showToast(
                            'Starting instant meeting',
                            `Inviting ${member.name} to verified Achilles room.`,
                            'info'
                          );
                        }}
                      >
                        <Video className="h-3.5 w-3.5" />
                        Meet
                      </Button>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {deptMembers.length === 0 && (
            <div className="py-10 text-center text-sm text-muted-foreground">
              No contacts match &ldquo;{search}&rdquo;.
            </div>
          )}
        </div>
      </div>
    </>
  );
};
