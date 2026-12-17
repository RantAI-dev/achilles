import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Search, X } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { formatMutationError } from '../../api/errors';
import { useExternalContacts } from '../../api/queries/useContacts';
import { Button } from '../../components/ui/button';
import { SheetDialog, SheetDialogContent } from '../../components/ui/sheet-dialog';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { useAchilles } from '../../store/AchillesContext';
import { useIsPhone } from '../../lib/phone';
import { PHONE_AVATAR } from './phoneRoom';
import { buildExternalPicker, pickerItemProfile } from './state/externalPicker';
import { chatNav } from './state/chatNav';
import { useCreateChannel } from './state/useChat';

interface NewChannelDialogProps {
  open: boolean;
  preselectedUserIds: string[];
  isGuest: boolean;
  onOpenChange: (open: boolean) => void;
  /** Opened from New chat: Back, Escape and a swipe down return there instead of closing. */
  onBack?: () => void;
}

export const NewChannelDialog: React.FC<NewChannelDialogProps> = ({
  open,
  preselectedUserIds,
  isGuest,
  onOpenChange,
  onBack,
}) => {
  // Creating closes for good; only leaving without a group goes back to New chat.
  const dismiss = (next: boolean) => (!next && onBack ? onBack() : onOpenChange(next));
  const { currentUser, users, getUserById } = useAchilles();
  const { canAccess } = useAccess();
  const createChannel = useCreateChannel();
  const isPhone = useIsPhone();
  const { data: acceptedExternals } = useExternalContacts(
    { status: 'accepted' },
    { enabled: open && canAccess('contacts') }
  );

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [isExternal, setIsExternal] = useState(false);
  const [memberSearch, setMemberSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  // isPending updates only after a re-render, so a second submit in the same tick still sees false.
  const submittingRef = useRef(false);

  useEffect(() => {
    if (open) {
      setName('');
      setDescription('');
      setIsExternal(false);
      setMemberSearch('');
      setSelectedIds(preselectedUserIds.filter((id) => id !== currentUser.id));
      setErrorMsg(null);
    }
  }, [open, preselectedUserIds, currentUser.id]);

  const externalItems = useMemo(
    () => buildExternalPicker(users, acceptedExternals, currentUser.id),
    [users, acceptedExternals, currentUser.id]
  );

  const candidates = useMemo(() => {
    const q = memberSearch.trim().toLowerCase();
    if (isExternal) {
      const filtered = !q
        ? externalItems
        : externalItems.filter(
            (item) => item.displayName.toLowerCase().includes(q) || item.subtitle.toLowerCase().includes(q)
          );
      return filtered.map((item) => pickerItemProfile(item, users));
    }
    const others = users.filter((u) => u.id !== currentUser.id);
    if (!q) return others.map((u) => ({ ...u, isExternal: false }));
    return others
      .filter(
        (u) =>
          u.name.toLowerCase().includes(q) ||
          u.role.toLowerCase().includes(q) ||
          u.departmentName.toLowerCase().includes(q)
      )
      .map((u) => ({ ...u, isExternal: false }));
  }, [users, currentUser.id, memberSearch, isExternal, externalItems]);

  const toggleMember = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  // Switching the mode drops the selections that cannot be members of the new kind of group.
  const internalIds = useMemo(
    () => new Set(users.filter((u) => u.id !== currentUser.id).map((u) => u.id)),
    [users, currentUser.id]
  );
  const externalIds = useMemo(() => new Set(externalItems.map((item) => item.userId)), [externalItems]);
  const handleExternalChange = (external: boolean) => {
    setIsExternal(external);
    const allowed = external ? externalIds : internalIds;
    setSelectedIds((prev) => prev.filter((id) => allowed.has(id)));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = name.trim();
    if (!cleaned || createChannel.isPending || submittingRef.current) return;
    submittingRef.current = true;
    setErrorMsg(null);
    try {
      const conv = await createChannel.mutateAsync({
        name: cleaned,
        description: description.trim() || undefined,
        memberIds: selectedIds,
        isExternal,
      });
      chatNav.setActiveConversationId(conv.id);
      onOpenChange(false);
    } catch (err) {
      setErrorMsg(formatMutationError(err));
    } finally {
      submittingRef.current = false;
    }
  };

  return (
    <SheetDialog open={open && !isGuest} onOpenChange={dismiss}>
      <SheetDialogContent
        backLabel={onBack ? 'Back' : undefined}
        error={errorMsg}
        title={isPhone ? 'New group' : 'New Group Chat'}
        action={{ label: createChannel.isPending ? 'Creating…' : 'Create', disabled: !name.trim() || createChannel.isPending, form: 'new-channel-form' }}
        description={isExternal ? 'Create a group with colleagues and accepted contacts from other organizations.' : 'Create a group conversation with members of your organization.'}
        className="max-w-lg p-0 overflow-hidden h-[min(82vh,640px)] max-h-[82vh] flex flex-col"
      >
        <form id="new-channel-form" onSubmit={handleSubmit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
          <div className="p-5 space-y-3.5 flex-1 min-h-0 overflow-y-auto max-md:px-4 max-md:pt-2">
            <div>
              <label
                htmlFor="new-channel-name"
                className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground max-md:text-[13px] max-md:font-medium max-md:normal-case max-md:tracking-normal max-md:text-foreground mb-1.5"
              >
                Group Name
              </label>
              <input
                id="new-channel-name"
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. q4-launch or design-reviews"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary max-md:h-[46px] max-md:rounded-[14px] max-md:border-transparent max-md:bg-muted max-md:text-base"
              />
            </div>

            <div>
              <label
                htmlFor="new-channel-desc"
                className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground max-md:text-[13px] max-md:font-medium max-md:normal-case max-md:tracking-normal max-md:text-foreground mb-1.5"
              >
                Description (Optional)
              </label>
              <input
                id="new-channel-desc"
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Purpose of this group..."
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary max-md:h-[46px] max-md:rounded-[14px] max-md:border-transparent max-md:bg-muted max-md:text-base"
              />
            </div>

            <div>
              <label
                htmlFor="new-channel-external"
                className="flex cursor-pointer items-center justify-between gap-3 rounded-md border border-input px-3 py-2.5"
              >
                <span>
                  <span className="block text-sm font-medium text-foreground">External group</span>
                  <span className="block text-xs text-muted-foreground">
                    Invite accepted contacts from other organizations.
                  </span>
                </span>
                <input
                  id="new-channel-external"
                  type="checkbox"
                  checked={isExternal}
                  onChange={(e) => handleExternalChange(e.target.checked)}
                  className="h-4 w-4 shrink-0 accent-primary"
                />
              </label>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground max-md:text-[13px] max-md:font-medium max-md:normal-case max-md:tracking-normal max-md:text-foreground tabular-nums">
                  Add Members ({selectedIds.length} selected)
                </label>
              </div>

              {selectedIds.length > 0 && (
                <div className="flex flex-wrap gap-1.5 mb-2">
                  {selectedIds.map((uid) => {
                    const u =
                      candidates.find((c) => c.id === uid) ?? getUserById(uid);
                    return (
                      <button
                        key={uid}
                        type="button"
                        onClick={() => toggleMember(uid)}
                        className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/60 pl-1.5 pr-2.5 py-0.5 text-xs font-medium text-foreground hover:bg-accent cursor-pointer"
                      >
                        <UserAvatar user={u} size="xs" />
                        <span>{u.name}</span>
                        <X className="h-3.5 w-3.5 text-muted-foreground" />
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="relative mb-2">
                <Search className="h-4 w-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={memberSearch}
                  onChange={(e) => setMemberSearch(e.target.value)}
                  placeholder={isPhone ? 'Search people' : 'Search Contacts by name, role, or department...'}
                  className="w-full h-9 rounded-md border border-input bg-background max-md:pl-11 pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary max-md:h-[46px] max-md:rounded-[14px] max-md:border-transparent max-md:bg-muted max-md:text-base"
                />
              </div>

              <div className="max-h-44 overflow-y-auto rounded-md border border-border divide-y divide-border max-md:-mx-4 max-md:max-h-none max-md:overflow-visible max-md:border-0 max-md:divide-y-0">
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
                            {[u.role, u.departmentName].filter(Boolean).join(' · ') || u.email}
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
            </div>
          </div>

          <div className="px-5 py-3 bg-muted/40 border-t border-border flex items-center justify-end gap-2 shrink-0 max-md:hidden">
            <Button type="button" variant="ghost" size="sm" onClick={() => dismiss(false)}>
              {onBack ? 'Back' : 'Cancel'}
            </Button>
            {/* min-width fits the longer label, so Cancel does not move while the label changes. */}
            <Button
              type="submit"
              size="sm"
              className="min-w-[8.5rem]"
              disabled={!name.trim() || createChannel.isPending}
            >
              {createChannel.isPending ? 'Creating…' : 'Create Group'}
            </Button>
          </div>
        </form>
      </SheetDialogContent>
    </SheetDialog>
  );
};
