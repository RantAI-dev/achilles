import React from 'react';
import { Clock, Mail, MessageSquare, UserPlus, Video } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { PersonAvatar } from '../../components/profile/PersonAvatar';
import { ProfileCardTrigger } from '../../components/profile/ProfileCardTrigger';
import { Button } from '../../components/ui/button';
import { STATUS_LABELS } from '../../components/ui/UserAvatar';
import { useAchilles } from '../../store/AchillesContext';
import type { PresenceStatus } from '../../types/achilles';
import { chatNav } from '../chat/state/chatNav';
import { useOpenChatDm } from '../chat/useOpenChatDm';

export interface ContactMemberRowProps {
  userId: string;
  name: string;
  email: string;
  /** Role or job title, shown before the email. An empty string hides it. */
  title: string;
  departmentName?: string;
  /** Presence of the person. Undefined when unknown, which hides the badge and the dot. */
  status?: PresenceStatus;
  /** Working hours and time zone, already formatted. An empty string hides the line. */
  scheduleText: string;
  managerName?: string;
  isGuest: boolean;
  /**
   * Org chart rows open the profile card when the name is clicked. The flat list keeps its plain
   * markup: its names are headings, and a button cannot hold headings.
   */
  profileCard?: boolean;
}

/** One person in a contact list: identity, presence, schedule, and the actions that person allows. */
export const ContactMemberRow: React.FC<ContactMemberRowProps> = ({
  userId,
  name,
  email,
  title,
  departmentName,
  status,
  scheduleText,
  managerName,
  isGuest,
  profileCard = false,
}) => {
  const { openComposeMail, setAppMode, setActiveModule, showToast } = useAchilles();
  const openChatDm = useOpenChatDm();
  const { canAccess } = useAccess();

  const showPresence = canAccess('presence');
  const showCalendar = canAccess('calendar');
  const showChat = canAccess('chat');
  const showMail = canAccess('mail');
  const showMeetings = canAccess('meetings');
  const showDepartments = canAccess('contacts.departments');
  const hasActions = showChat || showMail || showMeetings;

  const Box = profileCard ? 'span' : 'div';
  const Heading = profileCard ? 'span' : 'h3';
  const Line = profileCard ? 'span' : 'p';
  const lineClass = profileCard ? 'block mt-0.5 text-xs text-muted-foreground' : 'text-xs text-muted-foreground mt-0.5';

  const avatar = <PersonAvatar userId={userId} name={name} size="md" showPresence={showPresence} />;
  const meta =
    (showCalendar && scheduleText) || managerName ? (
      <Box className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
        {showCalendar && scheduleText && (
          <span className="inline-flex items-center gap-1">
            <Clock className="h-3.5 w-3.5" />
            {scheduleText}
          </span>
        )}
        {managerName && (
          <span>
            Reports to: <strong className="text-foreground">{managerName}</strong>
          </span>
        )}
      </Box>
    ) : null;

  const text = (
    <Box className="min-w-0">
      <Box className="flex items-center gap-2 flex-wrap">
        <Heading className="text-sm font-semibold text-foreground">{name}</Heading>
        {showPresence && status !== undefined && (
          <span className="rounded border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-muted-foreground">
            {STATUS_LABELS[status]}
          </span>
        )}
        {showDepartments && departmentName && <span className="text-xs text-muted-foreground">{departmentName}</span>}
      </Box>
      <Line className={lineClass}>
        {title ? <>{title} · </> : null}
        <span className="font-mono">{email}</span>
      </Line>
      {!profileCard && meta}
    </Box>
  );

  // The trigger's name is the person's name, title and email only; the schedule line sits beside it,
  // indented to the text column, so the button does not read "Reports to …" as part of the name.
  const identityClass = profileCard
    ? 'flex items-start sm:items-center gap-3 min-w-0 text-left rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
    : 'flex items-start sm:items-center gap-3 min-w-0';

  const identity = profileCard ? (
    <div className="min-w-0">
      <ProfileCardTrigger userId={userId} className={identityClass}>
        {avatar}
        {text}
      </ProfileCardTrigger>
      {meta && <div className="pl-12">{meta}</div>}
    </div>
  ) : (
    <div className={identityClass}>
      {avatar}
      {text}
    </div>
  );

  return (
    <div className="px-4 py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 hover:bg-muted/35 transition-colors">
      {identity}

      {hasActions && (
        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
          {showChat && (
            <Button variant="outline" size="sm" onClick={() => void openChatDm(userId, 'dm')}>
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
                chatNav.openGroupDialog([userId]);
              }}
            >
              <UserPlus className="h-3.5 w-3.5" />
              <span>New Group Chat</span>
            </Button>
          )}
          {showMail && (
            <Button variant="outline" size="sm" onClick={() => openComposeMail(email)}>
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
                showToast('Starting instant meeting', `Inviting ${name} to verified Achilles room.`, 'info');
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
};
