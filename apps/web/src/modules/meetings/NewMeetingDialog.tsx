import React, { useEffect, useMemo, useState } from 'react';
import { Calendar as CalendarIcon, Check, Video } from 'lucide-react';
import { useCreateMeeting } from '../../api/queries/useMeetings';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { Switch } from '../../components/ui/switch';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { useAchilles } from '../../store/AchillesContext';
import { setActiveMeetingId } from './state/meetingsNav';

interface NewMeetingDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const NewMeetingDialog: React.FC<NewMeetingDialogProps> = ({ open, onOpenChange }) => {
  const { currentUser, users, showToast } = useAchilles();
  const createMeeting = useCreateMeeting();

  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<'instant' | 'scheduled'>('instant');
  const [participantIds, setParticipantIds] = useState<string[]>([]);
  const [isLobbyEnabled, setIsLobbyEnabled] = useState(false);

  useEffect(() => {
    if (open) {
      setTitle('');
      setKind('instant');
      setParticipantIds([]);
      setIsLobbyEnabled(false);
    }
  }, [open]);

  const otherUsers = useMemo(
    () => users.filter((u) => u.id !== currentUser.id),
    [users, currentUser.id]
  );

  const toggleParticipant = (uid: string) => {
    setParticipantIds((prev) =>
      prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || createMeeting.isPending) return;
    try {
      const created = await createMeeting.mutateAsync({
        title: title.trim(),
        kind,
        participantIds,
        isLobbyEnabled,
      });
      setActiveMeetingId(created.id);
      onOpenChange(false);
    } catch {
      showToast('Could not create meeting', 'Please check the meeting details and try again.', 'info');
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="New Meeting"
        description="Start an instant video room or schedule an upcoming meeting."
        className="max-w-lg p-0 overflow-hidden max-h-[88vh] flex flex-col"
      >
        <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0 overflow-hidden">
          <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
            <div className="space-y-1.5">
              <label htmlFor="new-meeting-title" className="text-xs font-medium text-foreground block">
                Meeting Title
              </label>
              <input
                id="new-meeting-title"
                type="text"
                autoFocus
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Add meeting title"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
              />
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground block">Meeting Type</span>
              <SegmentedControl<'instant' | 'scheduled'>
                size="md"
                fullWidth
                value={kind}
                onValueChange={setKind}
                ariaLabel="Meeting type"
                options={[
                  {
                    value: 'instant',
                    label: 'Instant',
                    icon: <Video className="h-3.5 w-3.5" />,
                  },
                  {
                    value: 'scheduled',
                    label: 'Scheduled',
                    icon: <CalendarIcon className="h-3.5 w-3.5" />,
                  },
                ]}
              />
            </div>

            <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/35 px-3.5 py-2.5">
              <label htmlFor="new-meeting-lobby" className="min-w-0 cursor-pointer">
                <p className="text-xs font-medium text-foreground">Lobby (Waiting Room)</p>
                <p className="text-[11px] text-muted-foreground">
                  Require host approval before invitees enter the room
                </p>
              </label>
              <Switch
                id="new-meeting-lobby"
                checked={isLobbyEnabled}
                onCheckedChange={setIsLobbyEnabled}
                aria-label="Lobby"
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  Invitees ({1 + participantIds.length})
                </span>
                <span className="text-[11px] text-muted-foreground">Host is auto-included</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/35 bg-primary/10 px-2.5 py-1 text-xs font-medium text-foreground">
                  <UserAvatar user={currentUser} size="xs" />
                  <span>{currentUser.name.split(' ')[0]} (Host)</span>
                </span>

                {otherUsers.map((u) => {
                  const selected = participantIds.includes(u.id);
                  return (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => toggleParticipant(u.id)}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer ${
                        selected
                          ? 'border-primary bg-primary/10 text-foreground'
                          : 'border-border bg-background text-muted-foreground hover:text-foreground hover:bg-muted/50'
                      }`}
                    >
                      <UserAvatar user={u} size="xs" />
                      <span>{u.name}</span>
                      {selected && <Check className="h-3 w-3 text-primary shrink-0" />}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="default"
              size="sm"
              disabled={!title.trim() || createMeeting.isPending}
            >
              Create Meeting
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
