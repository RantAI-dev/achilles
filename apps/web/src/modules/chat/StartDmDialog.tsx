import React, { useEffect, useMemo, useState } from 'react';
import { Globe, Search, UsersRound } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { formatMutationError } from '../../api/errors';
import { useExternalContacts } from '../../api/queries/useContacts';
import { SheetDialog, SheetDialogContent } from '../../components/ui/sheet-dialog';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { useAchilles } from '../../store/AchillesContext';
import { useIsPhone } from '../../lib/phone';
import { PHONE_AVATAR } from './phoneRoom';
import { syntheticUserProfile } from './chatHelpers';
import { useGuestCollaboratorIds } from './useGuestCollaboratorIds';
import { chatNav } from './state/chatNav';
import { useOpenDm } from './state/useChat';

interface StartDmDialogProps {
  open: boolean;
  isGuest: boolean;
  onOpenChange: (open: boolean) => void;
}

export const StartDmDialog: React.FC<StartDmDialogProps> = ({ open, isGuest, onOpenChange }) => {
  const { currentUser, users } = useAchilles();
  const { canAccess } = useAccess();
  const openDm = useOpenDm();
  const isPhone = useIsPhone();
  const guestCollaboratorIds = useGuestCollaboratorIds();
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
    <SheetDialog open={open} onOpenChange={onOpenChange}>
      <SheetDialogContent
        title={isPhone ? 'New chat' : 'New Direct Message'}
        description="Select a colleague or accepted external contact to open a 1:1 conversation."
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
              // A sheet opened by touch shows the people first; the keyboard comes when the field is tapped.
              autoFocus={!isPhone}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={isPhone ? 'Search people' : 'Search colleagues or external contacts...'}
              className="w-full h-9 rounded-md border border-input bg-background pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary max-md:h-[46px] max-md:rounded-[14px] max-md:border-transparent max-md:bg-muted max-md:text-base max-md:pl-11"
            />
          </div>

          <div className="max-h-72 overflow-y-auto rounded-md border border-border divide-y divide-border max-md:-mx-4 max-md:max-h-none max-md:overflow-visible max-md:border-0 max-md:divide-y-0">
            {isPhone && !isGuest && !search.trim() && (
              <button
                type="button"
                onClick={() => chatNav.openGroupDialog([])}
                className="flex w-full cursor-pointer items-center gap-3 px-4 py-2 text-left text-base font-medium active:bg-muted"
              >
                <span className="grid h-11 w-11 place-items-center rounded-full bg-muted">
                  <UsersRound className="h-5 w-5" />
                </span>
                New group
              </button>
            )}
            {orgCandidates.map((u) => (
              <button
                key={u.id}
                type="button"
                disabled={openDm.isPending}
                onClick={() => void handlePick(u.id, 'dm')}
                className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left hover:bg-accent/70 transition-colors cursor-pointer max-md:px-4 max-md:py-2 max-md:hover:bg-transparent max-md:active:bg-muted"
              >
                <div className="flex items-center gap-2.5 min-w-0 max-md:gap-3">
                  <UserAvatar user={u} size="sm" showPresence className={PHONE_AVATAR} />
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground truncate max-md:text-base">{u.name}</p>
                    <p className="text-xs text-muted-foreground truncate max-md:text-sm">
                      {[u.role, u.departmentName].filter(Boolean).join(' · ') || u.email}
                    </p>
                  </div>
                </div>
                <span className="text-xs font-medium text-primary shrink-0 max-md:hidden">Message →</span>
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
                  className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left hover:bg-accent/70 transition-colors cursor-pointer max-md:px-4 max-md:py-2 max-md:hover:bg-transparent max-md:active:bg-muted"
                >
                  <div className="flex items-center gap-2.5 min-w-0 max-md:gap-3">
                    <UserAvatar user={profile} size="sm" className={PHONE_AVATAR} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <p className="text-sm font-medium text-foreground truncate max-md:text-base">
                          {contact.displayName}
                        </p>
                        <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300 shrink-0">
                          <Globe className="h-2.5 w-2.5" />
                          External
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground truncate max-md:text-sm">
                        {contact.email} · {contact.organizationName}
                      </p>
                    </div>
                  </div>
                  <span className="text-xs font-medium text-primary shrink-0 max-md:hidden">Message →</span>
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
      </SheetDialogContent>
    </SheetDialog>
  );
};
