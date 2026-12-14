import React from 'react';
import { Check } from 'lucide-react';
import type { MeetingDetail } from '../../api/clients/meetings';
import { Button } from '../../components/ui/button';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';

interface MeetingNotLetInGroupProps {
  rejectedParticipants: MeetingDetail['participants'];
  isBusy: boolean;
  getUserById: (id: string) => UserProfile;
  onLetIn: (userId: string) => void;
}

/**
 * People the host turned away stay on the roster as `rejected` rows, invisible in Participants.
 * Only the host sees this group, so a mistaken Deny or Remove can be undone here. Letting someone
 * in reuses the admit request: the server moves `rejected` to `admitted`.
 */
export const MeetingNotLetInGroup: React.FC<MeetingNotLetInGroupProps> = ({
  rejectedParticipants,
  isBusy,
  getUserById,
  onLetIn,
}) => {
  if (rejectedParticipants.length === 0) return null;
  return (
    <div className="space-y-2">
      <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        Not let in
      </h3>
      <div className="space-y-2">
        {rejectedParticipants.map((p) => {
          const user = getUserById(p.userId);
          return (
            <div
              key={p.userId}
              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/35 p-2.5"
            >
              <div className="flex items-center gap-2 min-w-0">
                <UserAvatar user={user} size="sm" />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground truncate">{user.name}</p>
                  <p className="text-xs text-muted-foreground">Not let in yet</p>
                </div>
              </div>
              <Button
                type="button"
                variant="default"
                size="sm"
                className="shrink-0"
                disabled={isBusy}
                aria-label={`Let in ${user.name}`}
                onClick={() => onLetIn(p.userId)}
              >
                <Check className="h-3.5 w-3.5" />
                <span>Let in</span>
              </Button>
            </div>
          );
        })}
      </div>
    </div>
  );
};
