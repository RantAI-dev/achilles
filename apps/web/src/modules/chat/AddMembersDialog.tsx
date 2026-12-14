import React, { useEffect, useMemo, useState } from 'react';
import { Check, Search } from 'lucide-react';
import type { Conversation, Member } from '../../api/clients/chat';
import { formatMutationError } from '../../api/errors';
import { Button } from '../../components/ui/button';
import { SheetDialog, SheetDialogContent } from '../../components/ui/sheet-dialog';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { useAchilles } from '../../store/AchillesContext';
import type { UserProfile } from '../../types/achilles';
import { conversationDisplayName } from './chatHelpers';
import { useIsPhone } from '../../lib/phone';
import { PHONE_AVATAR } from './phoneRoom';
import { useAccess } from '../../api/AccessProvider';
import { useExternalContacts } from '../../api/queries/useContacts';
import { buildExternalPicker, pickerItemProfile } from './state/externalPicker';
import { useAddMembers } from './state/useChat';

interface AddMembersDialogProps {
  open: boolean;
  conversation: Conversation;
  members: Member[];
  isGuest: boolean;
  onOpenChange: (open: boolean) => void;
}

export const AddMembersDialog: React.FC<AddMembersDialogProps> = ({
  open,
  conversation,
  members,
  isGuest,
  onOpenChange,
}) => {
  const { currentUser, users } = useAchilles();
  const { canAccess } = useAccess();
  const addMembers = useAddMembers();
  const isPhone = useIsPhone();
  const { data: acceptedExternals } = useExternalContacts(
    { status: 'accepted' },
    { enabled: open && canAccess('contacts') }
  );
  const isExternalGroup = conversation.kind === 'channel' && conversation.isExternal;

  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setSearch('');
      setSelectedIds([]);
      setErrorMsg(null);
    }
  }, [open]);

  const memberSet = useMemo(() => new Set(members.map((m) => m.userId)), [members]);

  const candidates = useMemo<Array<UserProfile & { isExternal?: boolean }>>(() => {
    const q = search.trim().toLowerCase();
    if (isExternalGroup) {
      const items = buildExternalPicker(users, acceptedExternals, currentUser.id);
      return items
        .filter((item) => !memberSet.has(item.userId))
        .filter(
          (item) =>
            !q ||
            item.displayName.toLowerCase().includes(q) ||
            item.subtitle.toLowerCase().includes(q)
        )
        .map((item) => pickerItemProfile(item, users));
    }
    return users.filter((u) => {
      if (memberSet.has(u.id)) return false;
      if (!q) return true;
      return (
        u.name.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        u.departmentName.toLowerCase().includes(q)
      );
    });
  }, [users, memberSet, search, isExternalGroup, acceptedExternals, currentUser.id]);

  const toggleMember = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const handleConfirm = async () => {
    if (selectedIds.length === 0 || addMembers.isPending) return;
    setErrorMsg(null);
    try {
      await addMembers.mutateAsync({
        conversationId: conversation.id,
        userIds: selectedIds,
      });
      onOpenChange(false);
    } catch (err) {
      setErrorMsg(formatMutationError(err));
    }
  };

  const label = conversationDisplayName(conversation);

  return (
    <SheetDialog open={open && !isGuest && conversation.kind === 'channel'} onOpenChange={onOpenChange}>
      <SheetDialogContent
        title={isPhone ? 'Add members' : `Add Members to ${label}`}
        action={{
          label: addMembers.isPending ? 'Adding…' : selectedIds.length > 0 ? `Add ${selectedIds.length}` : 'Add',
          disabled: selectedIds.length === 0 || addMembers.isPending,
          run: () => void handleConfirm(),
        }}
        description="Invite additional colleagues from Contacts into this group."
        className="max-w-md p-0 overflow-hidden max-h-[80vh] flex flex-col"
      >
        <div className="p-5 space-y-3 flex-1 min-h-0 overflow-y-auto max-md:px-4 max-md:pt-2">
          {errorMsg && (
            <p
              role="alert"
              className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
            >
              {errorMsg}
            </p>
          )}

          <div className="relative">
            <Search className="h-4 w-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search Contacts..."
              className="w-full h-9 rounded-md border border-input bg-background pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary max-md:h-[46px] max-md:rounded-[14px] max-md:border-transparent max-md:bg-muted max-md:text-base max-md:pl-11"
            />
          </div>

          {candidates.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              Everyone in Contacts is already in {label}.
            </p>
          ) : (
            <div className="max-h-56 overflow-y-auto rounded-md border border-border divide-y divide-border max-md:-mx-4 max-md:max-h-none max-md:overflow-visible max-md:border-0 max-md:divide-y-0">
              {candidates.map((u) => {
                const selected = selectedIds.includes(u.id);
                return (
                  <button
                    key={u.id}
                    type="button"
                    onClick={() => toggleMember(u.id)}
                    aria-pressed={selected}
                    className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left transition-colors cursor-pointer max-md:px-4 ${
                      selected ? 'bg-primary/8 max-md:bg-transparent' : 'hover:bg-accent/60 max-md:hover:bg-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0 max-md:gap-3">
                      <UserAvatar user={u} size="sm" showPresence className={PHONE_AVATAR} />
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground truncate max-md:text-base">
                          {u.name}
                          {u.isExternal && (
                            <span className="ml-1.5 rounded border border-amber-500/25 bg-amber-500/10 px-1 py-px text-[10px] font-medium text-amber-700 dark:text-amber-300">
                              External
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-muted-foreground truncate max-md:text-sm">
                          {u.role || u.email}
                        </p>
                      </div>
                    </div>
                    <span
                      className={`h-4 w-4 max-md:h-6 max-md:w-6 max-md:rounded-full rounded border flex items-center justify-center shrink-0 ${
                        selected
                          ? 'bg-primary border-primary text-primary-foreground'
                          : 'border-input'
                      }`}
                    >
                      {selected && <Check className="h-3 w-3" />}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="px-5 py-3 bg-muted/40 border-t border-border flex items-center justify-end gap-2 shrink-0 max-md:hidden">
          <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={selectedIds.length === 0 || addMembers.isPending}
            onClick={() => void handleConfirm()}
            className="tabular-nums"
          >
            {addMembers.isPending ? 'Adding…' : `Add Selected (${selectedIds.length})`}
          </Button>
        </div>
      </SheetDialogContent>
    </SheetDialog>
  );
};
