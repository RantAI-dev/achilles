import React, { createContext, useContext } from 'react';
import { Archive } from 'lucide-react';
import type { Conversation, Member } from '../../api/clients/chat';
import type { UserProfile } from '../../types/achilles';
import { formatFullDateTime } from './chatHelpers';

const RoomArchivedContext = createContext(false);

/** True inside an archived room: reactions, pins, buzzes, replies and member adds are hidden there. */
export const RoomArchivedProvider: React.FC<{ archived: boolean; children: React.ReactNode }> = ({
  archived,
  children,
}) => <RoomArchivedContext.Provider value={archived}>{children}</RoomArchivedContext.Provider>;

export function useRoomArchived(): boolean {
  return useContext(RoomArchivedContext);
}

interface ArchivedRoomBannerProps {
  conversation: Conversation;
  members: readonly Member[];
  usersById: Map<string, UserProfile>;
}

/** Shown above the timeline of an archived group, naming who archived it and when. */
export const ArchivedRoomBanner: React.FC<ArchivedRoomBannerProps> = ({
  conversation,
  members,
  usersById,
}) => {
  const { archivedAt, archivedBy } = conversation;
  if (!archivedAt) return null;

  const archiverName = archivedBy
    ? members.find((m) => m.userId === archivedBy)?.displayName ??
      usersById.get(archivedBy)?.name ??
      'a former member'
    : null;
  const when = formatFullDateTime(archivedAt);

  return (
    <div
      role="status"
      data-testid="archived-room-banner"
      className="shrink-0 flex items-center gap-2 px-4 md:px-6 py-2 border-b border-border bg-amber-500/10 text-sm text-amber-800 dark:text-amber-200"
    >
      <Archive className="h-4 w-4 shrink-0" />
      <span>
        {archiverName
          ? `This group was archived by ${archiverName} on ${when}.`
          : `This group was archived automatically after its last member left, on ${when}.`}
      </span>
    </div>
  );
};

/** Replaces the composer of an archived group. Reading, the thread panel and Leave stay available. */
export const ArchivedComposerNotice: React.FC = () => (
  <div
    data-testid="archived-composer-notice"
    className="p-4 border-t border-border bg-card text-center text-sm text-muted-foreground"
  >
    This group is archived, so nobody can send messages, reactions or pins. An owner or admin can unarchive it.
  </div>
);
