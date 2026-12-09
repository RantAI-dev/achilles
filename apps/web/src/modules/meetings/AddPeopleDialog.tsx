import React, { useEffect, useState } from 'react';
import type { MeetingDetail } from '../../api/clients/meetings';
import { isApiError } from '../../api/errors';
import { useAddMeetingParticipants } from '../../api/queries/useMeetings';
import { Button } from '../../components/ui/button';
import { Checkbox } from '../../components/ui/checkbox';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { SearchInput } from '../../components/ui/SearchInput';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { useAchilles } from '../../store/AchillesContext';

/** A person whose row holds a seat is already on the meeting. A rejected row can be added again. */
const SEATED_STATES = new Set(['admitted', 'pending', 'waiting']);
export const MEETING_LIMIT_MESSAGE = 'A meeting holds up to 100 people.';

interface AddPeopleDialogProps {
  meeting: MeetingDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** The host's picker that adds people of the org to a meeting that already exists. */
export const AddPeopleDialog: React.FC<AddPeopleDialogProps> = ({ meeting, open, onOpenChange }) => {
  const { currentUser, users, showToast } = useAchilles();
  const addPeople = useAddMeetingParticipants();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [limitMessage, setLimitMessage] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelected([]);
      setLimitMessage(null);
    }
  }, [open]);

  const seated = new Set(
    meeting.participants.filter((p) => SEATED_STATES.has(p.admissionState)).map((p) => p.userId)
  );
  const needle = query.trim().toLowerCase();
  const candidates = users.filter(
    (u) => u.id !== currentUser.id && !seated.has(u.id) && (needle === '' || u.name.toLowerCase().includes(needle))
  );

  const toggle = (userId: string) => {
    setSelected((prev) => (prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId]));
  };

  const handleAdd = async () => {
    if (selected.length === 0 || addPeople.isPending) return;
    setLimitMessage(null);
    try {
      await addPeople.mutateAsync({ id: meeting.id, userIds: selected });
      onOpenChange(false);
    } catch (err) {
      if (isApiError(err, 'meeting_participant_limit_reached')) {
        setLimitMessage(MEETING_LIMIT_MESSAGE);
      } else {
        showToast('Could not add people', 'Please try again.', 'info');
      }
    }
  };

  const count = selected.length;
  const emptyText = needle === '' ? 'Everyone is already on this meeting.' : 'No people match';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Add people"
        description="Each person you add gets an invitation and sees this meeting in their list."
        className="max-w-lg p-0 overflow-hidden max-h-[88vh] flex flex-col"
      >
        <div className="p-5 space-y-3 flex-1 min-h-0 flex flex-col">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="Search people"
            ariaLabel="Search people"
          />
          <div className="max-h-72 overflow-y-auto space-y-0.5">
            {candidates.length === 0 ? (
              <p className="px-2 py-3 text-sm text-muted-foreground">{emptyText}</p>
            ) : (
              candidates.map((u) => (
                <label
                  key={u.id}
                  className="flex items-center gap-2.5 rounded-md px-2 py-1.5 cursor-pointer hover:bg-muted/50"
                >
                  <Checkbox
                    checked={selected.includes(u.id)}
                    onCheckedChange={() => toggle(u.id)}
                    aria-label={u.name}
                  />
                  <UserAvatar user={u} size="xs" />
                  <span className="text-sm text-foreground truncate">{u.name}</span>
                </label>
              ))
            )}
          </div>
          {limitMessage && (
            <p role="alert" className="text-xs text-destructive">
              {limitMessage}
            </p>
          )}
        </div>

        <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
          <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={count === 0 || addPeople.isPending}
            onClick={() => void handleAdd()}
          >
            {count === 1 ? 'Add 1 person' : `Add ${count} people`}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
