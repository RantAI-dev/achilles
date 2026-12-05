import React from 'react';
import { Switch } from '../../components/ui/switch';
import { formatMutationError } from '../../api/errors';
import { toast } from 'sonner';
import type { Conversation } from '../../api/clients/chat';
import { useSetHistoryVisibility } from './state/useHistoryVisibility';

export interface HistoryVisibilitySettingProps {
  conversation: Conversation;
  /** Owner or admin of a live channel. Everyone else sees the switch, read-only. */
  canEdit: boolean;
}

/** The group-info switch for "new members can see chat history" (W2-13). Shown for channels only. */
export const HistoryVisibilitySetting: React.FC<HistoryVisibilitySettingProps> = ({ conversation, canEdit }) => {
  const setHistory = useSetHistoryVisibility(conversation.id);
  const checked = conversation.historyVisibleToNewMembers;

  const handleChange = (next: boolean) => {
    setHistory.mutate(next, {
      onError: (err) => toast.error(formatMutationError(err)),
    });
  };

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor="history-visible-to-new-members" className="text-sm text-foreground">
          New members can see chat history
        </label>
        <Switch
          id="history-visible-to-new-members"
          checked={checked}
          onCheckedChange={handleChange}
          disabled={!canEdit || setHistory.isPending}
          aria-label="New members can see chat history"
        />
      </div>
      <p className="text-xs text-muted-foreground">
        {checked
          ? 'Everyone sees the whole history, including people who join later.'
          : 'People who join later see messages from the day they join onward.'}
      </p>
    </div>
  );
};
