import React from 'react';
import { useAccess } from '../../api/AccessProvider';
import { Menu } from '@base-ui/react/menu';
import { Globe, Info, MoreHorizontal } from 'lucide-react';
import { buttonVariants } from '../../components/ui/button';
import { GroupAvatar } from '../../components/ui/GroupAvatar';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { useIsPhone } from '../../lib/phone';
import { CallButtons } from './CallButtons';
import { buildPeerUserProfile, conversationDisplayName } from './chatHelpers';
import { PhoneRoomBar, PhoneRoomTitle } from './PhoneRoomBar';
import { useRoomActions, type RoomActionsProps } from './RoomActions';
import { roomStatusLine } from './roomStatusLine';

interface ConversationHeaderProps extends RoomActionsProps {
  onBack: () => void;
  onOpenGroupInfo: () => void;
  groupInfoOpen?: boolean;
}

export const ConversationHeader: React.FC<ConversationHeaderProps> = ({
  onBack,
  onOpenGroupInfo,
  groupInfoOpen = false,
  ...room
}) => {
  const { conversation, usersById, members = [], membersLoaded = true } = room;
  const isPhone = useIsPhone();
  const { actions, dialogs } = useRoomActions(room);

  const title = conversationDisplayName(conversation);
  const peerProfile =
    conversation.kind === 'channel' ? null : buildPeerUserProfile(conversation, usersById);
  const { canAccess } = useAccess();
  const showPresence = canAccess('presence');
  const statusLine = roomStatusLine(conversation, membersLoaded ? members : [], usersById, showPresence);
  const avatar =
    conversation.kind === 'channel' ? (
      <GroupAvatar name={title} id={conversation.id} size="md" />
    ) : peerProfile ? (
      <UserAvatar user={peerProfile} size="md" showPresence={showPresence} />
    ) : null;

  // Archive, Dissolve and Leave are rows in Details on a phone, so the bar holds only Back, the room and calls.
  if (isPhone) {
    return (
      <header>
        <PhoneRoomBar backLabel="Back to conversations" onBack={onBack} actions={<CallButtons conversation={conversation} />}>
          <PhoneRoomTitle
            heading="h1"
            title={title}
            status={statusLine}
            avatar={peerProfile ? <UserAvatar user={peerProfile} size="sm" showPresence={showPresence} /> : <GroupAvatar name={title} id={conversation.id} size="sm" className="[&>div]:h-[34px] [&>div]:w-[34px]" />}
            pressed={groupInfoOpen}
            onOpen={onOpenGroupInfo}
          />
        </PhoneRoomBar>
      </header>
    );
  }

  return (
    <header className="h-14 px-3 md:pl-4 md:pr-2 border-b border-border flex items-center justify-between gap-2 md:gap-3 shrink-0">
      <div className="flex flex-1 items-center gap-2 md:gap-2.5 min-w-0">
        {/* The button lies over the avatar and name, so the name stays a heading. */}
        <div className="relative -ml-1.5 flex min-w-0 items-center gap-2 rounded-[10px] px-1.5 py-1 transition-colors duration-150 md:gap-2.5 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-muted/70">
          {avatar && <div className="shrink-0">{avatar}</div>}
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <h1 className="min-w-0 truncate text-base font-semibold leading-5 text-foreground md:text-sm md:leading-5">
                {title}
              </h1>
              {conversation.kind !== 'ext_dm' && (conversation.isExternal || conversation.hasExternalGuests) && (
                <span className="hidden shrink-0 items-center gap-1 rounded-md bg-amber-500/15 px-[7px] py-px text-xs font-medium text-amber-700 dark:text-amber-300 md:inline-flex">
                  <Globe className="h-3.5 w-3.5" />
                  {conversation.isExternal ? 'External' : 'External Guest'}
                </span>
              )}
            </div>
            {/* Keeps its line while the members load, so the title does not move. */}
            <p data-testid="room-header-status" className="h-[18px] truncate text-[13px] leading-[18px] text-muted-foreground tabular-nums">
              {statusLine}
            </p>
          </div>
          <button
            type="button"
            aria-label="Details"
            aria-pressed={groupInfoOpen}
            onClick={onOpenGroupInfo}
            className="absolute inset-0 cursor-pointer rounded-[10px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          />
        </div>
      </div>

      <div className="flex items-center gap-0.5 shrink-0">
        <CallButtons conversation={conversation} />
        <Menu.Root>
          <Tooltip content="Conversation options">
            <Menu.Trigger
              aria-label="Conversation options"
              data-room-focus-return
              className={buttonVariants({ variant: 'ghost', size: 'iconSm' })}
            >
              <MoreHorizontal className="h-4 w-4" />
            </Menu.Trigger>
          </Tooltip>
          <Menu.Portal>
            <Menu.Positioner sideOffset={6} align="end" className="z-50">
              <Menu.Popup className="w-44 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                <Menu.Item
                  onClick={onOpenGroupInfo}
                  className="flex items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                >
                  <Info className="h-4 w-4" />
                  <span>{groupInfoOpen ? 'Hide details' : 'Details'}</span>
                </Menu.Item>
                {actions.map(({ label, Icon, destructive, run }) => (
                  <Menu.Item
                    key={label}
                    disabled={!membersLoaded}
                    onClick={run}
                    className={`flex items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium cursor-pointer outline-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 ${
                      destructive
                        ? 'text-rose-600 dark:text-rose-400 data-[highlighted]:bg-rose-500/10'
                        : 'text-foreground data-[highlighted]:bg-accent'
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    <span>{label}</span>
                  </Menu.Item>
                ))}
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      </div>

      {dialogs}
    </header>
  );
};
