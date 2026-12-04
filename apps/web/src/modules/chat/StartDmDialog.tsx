import React, { useEffect, useMemo, useState } from 'react';
import { Globe, Search } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { formatMutationError } from '../../api/errors';
import { useExternalContacts } from '../../api/queries/useContacts';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { getCollaboratorIdsForGuest } from '../../lib/permissions';
import { useAchilles } from '../../store/AchillesContext';
import { syntheticUserProfile } from './chatHelpers';
import { chatNav } from './state/chatNav';
import { useChatPeerIds, useOpenDm } from './state/useChat';

interface StartDmDialogProps {
  open: boolean;
  isGuest: boolean;
  onOpenChange: (open: boolean) => void;
}

export const StartDmDialog: React.FC<StartDmDialogProps> = ({ open, isGuest, onOpenChange }) => {
  const { currentUser, users, projects, spaces, teams } = useAchilles();
  const { canAccess } = useAccess();
  const openDm = useOpenDm();
  const chatPeerIds = useChatPeerIds({ enabled: open && isGuest && canAccess('chat') });
  const { data: acceptedExternals = [] } = useExternalContacts(
    { status: 'accepted' },
    { enabled: open && !isGuest && canAccess('contacts') }
  );

  const [search, setSearch] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setSearch('');
      setErrorMsg(null);
    }
  }, [open]);

  const guestCollaboratorIds = useMemo(() => {
    if (!isGuest) return null;
    const ids = getCollaboratorIdsForGuest(currentUser, [], projects, spaces, teams);
    for (const id of chatPeerIds) ids.add(id);
    return ids;
  }, [isGuest, currentUser, projects, spaces, teams, chatPeerIds]);

  const orgCandidates = useMemo(() => {
    const q = search.trim().toLowerCase();
    return users.filter((u) => {
      if (u.id === currentUser.id) return false;
      if (guestCollaboratorIds && !guestCollaboratorIds.has(u.id)) return false;
      if (!q) return true;
      return (
        u.name.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        u.departmentName.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q)
      );
    });
  }, [users, currentUser.id, guestCollaboratorIds, search]);

  const externalCandidates = useMemo(() => {
    if (isGuest) return [];
    const q = search.trim().toLowerCase();
    return acceptedExternals.filter((c) => {
      if (c.status !== 'accepted' || !c.contact) return false;
      if (!q) return true;
      return (
        c.contact.displayName.toLowerCase().includes(q) ||
        c.contact.email.toLowerCase().includes(q) ||
        c.contact.organizationName.toLowerCase().includes(q)
      );
    });
  }, [isGuest, acceptedExternals, search]);

  const handlePick = async (userId: string, kind: 'dm' | 'ext_dm') => {
    if (openDm.isPending) return;
    setErrorMsg(null);
    try {
      const conv = await openDm.mutateAsync({ userId, kind });
      chatNav.setActiveConversationId(conv.id);
      onOpenChange(false);
    } catch (err) {
      setErrorMsg(formatMutationError(err));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="New Direct Message"
        description="Select a colleague or accepted external contact to open a 1:1 conversation."
        className="max-w-md p-0 overflow-hidden max-h-[80vh] flex flex-col"
      >
        <div className="p-5 space-y-3 flex-1 min-h-0 overflow-y-auto">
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
              autoFocus
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search colleagues or external contacts..."
              className="w-full h-9 rounded-md border border-input bg-background pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
            />
          </div>

          <div className="max-h-72 overflow-y-auto rounded-md border border-border divide-y divide-border">
            {orgCandidates.map((u) => (
              <button
                key={u.id}
                type="button"
                disabled={openDm.isPending}
                onClick={() => void handlePick(u.id, 'dm')}
                className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left hover:bg-accent/70 transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <UserAvatar user={u} size="sm" showPresence />
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground truncate">{u.name}</p>
                    <p className="text-xs text-muted-foreground truncate">
                      {[u.role, u.departmentName].filter(Boolean).join(' · ') || u.email}
                    </p>
                  </div>
                </div>
                <span className="text-xs font-medium text-primary shrink-0">Message →</span>
              </button>
            ))}

            {externalCandidates.map((ec) => {
              const contact = ec.contact!;
              const profile = syntheticUserProfile(
                contact.userId,
                contact.displayName,
                contact.organizationName
              );
              return (
                <button
                  key={ec.id}
                  type="button"
                  disabled={openDm.isPending}
                  onClick={() => void handlePick(contact.userId, 'ext_dm')}
                  className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left hover:bg-accent/70 transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <UserAvatar user={profile} size="sm" />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <p className="text-sm font-medium text-foreground truncate">
                          {contact.displayName}
                        </p>
                        <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300 shrink-0">
                          <Globe className="h-2.5 w-2.5" />
                          External
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground truncate">
                        {contact.email} · {contact.organizationName}
                      </p>
                    </div>
                  </div>
                  <span className="text-xs font-medium text-primary shrink-0">Message →</span>
                </button>
              );
            })}

            {orgCandidates.length === 0 && externalCandidates.length === 0 && (
              <p className="py-6 text-center text-sm text-muted-foreground">
                No matching colleagues or external contacts.
              </p>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
