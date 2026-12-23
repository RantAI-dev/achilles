import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Globe, Mail, MoreHorizontal, SearchX } from 'lucide-react';
import type { ExternalContact } from '../../api/clients/contacts';
import {
  useAcceptExternalContact,
  useBlockExternalContact,
  useExternalContacts,
  useRemoveExternalContact,
} from '../../api/queries/useContacts';
import { formatMutationError } from '../../api/errors';
import { Button } from '../../components/ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../components/ui/menu';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';
import { getInitials } from '../../lib/initials';
import { toneClass, toneForColor } from '../../lib/calendarTone';
import { LIST_ROW, ListEmpty, ListHeader } from './PeopleList';

const ADDED = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

export function filterExternalContacts(contacts: readonly ExternalContact[], search: string): ExternalContact[] {
  const q = search.trim().toLowerCase();
  if (!q) return [...contacts];
  return contacts.filter((c) => {
    const name = c.contact?.displayName.toLowerCase() ?? '';
    const org = c.contact?.organizationName.toLowerCase() ?? '';
    return (
      c.email.toLowerCase().includes(q) ||
      name.includes(q) ||
      org.includes(q) ||
      c.status.toLowerCase().includes(q) ||
      c.direction.toLowerCase().includes(q)
    );
  });
}

type Bucket = 'incoming' | 'connected' | 'invited' | 'blocked';

const BUCKETS: { id: Bucket; title: string }[] = [
  { id: 'incoming', title: 'Wants to connect' },
  { id: 'connected', title: 'Connected' },
  { id: 'invited', title: 'Invited' },
  { id: 'blocked', title: 'Blocked' },
];

function bucketOf(c: ExternalContact): Bucket {
  if (c.status === 'blocked') return 'blocked';
  if (c.status === 'accepted') return 'connected';
  return c.direction === 'incoming' ? 'incoming' : 'invited';
}

const EXTERNAL_GRID =
  'grid items-center gap-4 grid-cols-[minmax(0,1fr)_auto] @2xl/list:grid-cols-[minmax(0,1.3fr)_minmax(0,1.2fr)_minmax(0,0.6fr)_12rem]';

const ROUND = 'relative z-10 grid h-8 w-8 place-items-center rounded-full transition-colors duration-150 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

const ExternalAvatar: React.FC<{ contact: ExternalContact }> = ({ contact }) =>
  contact.contact ? (
    <span
      aria-hidden="true"
      className={cn(
        'grid h-9 w-9 shrink-0 place-items-center rounded-full text-xs font-semibold text-[var(--ce-text)] bg-[var(--ce-bg)]',
        toneClass(toneForColor(contact.id, contact.id))
      )}
    >
      {getInitials(contact.contact.displayName)}
    </span>
  ) : (
    <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-muted text-fg-3">
      <Mail className="h-4 w-4" />
    </span>
  );

/**
 * People outside the organization, grouped by where the connection stands: requests waiting for you
 * (accept or decline right in the row), connected, invited and blocked. Adding one lives in the header.
 */
export function ExternalContactsTab({ search = '' }: { search?: string } = {}) {
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [pendingRowId, setPendingRowId] = useState<string | null>(null);
  const { data: contacts = [], isLoading, error: loadError } = useExternalContacts();
  const acceptMutation = useAcceptExternalContact();
  const blockMutation = useBlockExternalContact();
  const removeMutation = useRemoveExternalContact();

  const visible = useMemo(() => filterExternalContacts(contacts, search), [contacts, search]);
  const listRef = useRef<HTMLDivElement>(null);
  const emptyRef = useRef<HTMLParagraphElement>(null);
  /** Where focus goes once the row that was acted on has left its group: the next row, else its heading. */
  const focusAfter = useRef<{ rowId: string; bucket: Bucket; nextId: string | null } | null>(null);

  useEffect(() => {
    const pending = focusAfter.current;
    const list = listRef.current;
    if (!pending) return;
    if (!list) {
      // The action emptied the visible list, so there is no row to land on. Drop the move (it must not fire
      // once rows come back) and, if focus fell to the page, put it on the empty message.
      focusAfter.current = null;
      const active = document.activeElement;
      if (emptyRef.current && (!active || active === document.body)) emptyRef.current.focus();
      return;
    }
    const current = list.querySelector<HTMLElement>(`[data-row-id="${pending.rowId}"]`);
    if (current?.closest<HTMLElement>('[data-bucket]')?.dataset.bucket === pending.bucket) return;
    focusAfter.current = null;
    const next = pending.nextId ? list.querySelector<HTMLElement>(`[data-row-id="${pending.nextId}"]`) : null;
    const target =
      next?.querySelector<HTMLElement>('button:not([disabled])') ??
      list.querySelector<HTMLElement>(`[data-heading="${pending.bucket}"]`) ??
      list;
    target.focus();
  });

  const run = async (id: string, action: () => Promise<unknown>, leavesGroup = false) => {
    if (leavesGroup) {
      const bucket = bucketOf(contacts.find((c) => c.id === id) ?? contacts[0]);
      const group = visible.filter((c) => bucketOf(c) === bucket);
      const at = group.findIndex((c) => c.id === id);
      focusAfter.current = { rowId: id, bucket, nextId: group[at + 1]?.id ?? null };
    }
    setRowErrors((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setPendingRowId(id);
    try {
      await action();
    } catch (err) {
      focusAfter.current = null;
      setRowErrors((prev) => ({ ...prev, [id]: formatMutationError(err) }));
    } finally {
      setPendingRowId((current) => (current === id ? null : current));
    }
  };

  if (isLoading) return <ListEmpty>Loading external contacts…</ListEmpty>;
  if (loadError) return <ListEmpty role="alert">{formatMutationError(loadError)}</ListEmpty>;
  if (visible.length === 0) {
    return <ListEmpty icon={search.trim() ? SearchX : Globe} ref={emptyRef} tabIndex={-1}>{search.trim() ? `No external contacts match “${search}”.` : 'No external contacts yet. Add one by email.'}</ListEmpty>;
  }

  return (
    <div ref={listRef} tabIndex={-1} className="@container/list px-4 pb-10 focus:outline-none">
      <ListHeader className={EXTERNAL_GRID}>
        <span>Name</span>
        <span className="hidden @2xl/list:block">Email</span>
        <span className="hidden @2xl/list:block">Added</span>
      </ListHeader>
      {BUCKETS.map(({ id: bucket, title }) => {
        const rows = visible.filter((c) => bucketOf(c) === bucket);
        if (rows.length === 0) return null;
        return (
          <div key={bucket} data-bucket={bucket} className="mb-3">
            <p id={`external-${bucket}`} data-heading={bucket} tabIndex={-1} className="px-2 pt-5 pb-1.5 text-[13px] font-medium text-foreground focus:outline-none">
              {title}
            </p>
            <div role="list" aria-labelledby={`external-${bucket}`}>
            {rows.map((c) => {
              const busy = pendingRowId === c.id;
              const name = c.contact?.displayName || c.email;
              const error = rowErrors[c.id];
              return (
                <div
                  key={c.id}
                  role="listitem"
                  data-row-id={c.id}
                  aria-label={`${name} ${c.email}`}
                  className={cn(LIST_ROW, EXTERNAL_GRID, 'hover:bg-hover focus-within:bg-hover has-[[data-popup-open]]:bg-hover')}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <ExternalAvatar contact={c} />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground max-md:text-[15px]">{name}</p>
                      <p className="truncate text-[13px] text-fg-2">
                        {c.contact ? c.contact.organizationName : bucket === 'invited' ? 'Waiting for a reply' : ''}
                      </p>
                      {error && (
                        <p role="alert" className="mt-0.5 text-xs text-destructive">
                          {error}
                        </p>
                      )}
                    </div>
                  </div>
                  <span className="hidden truncate text-[13px] text-fg-2 @2xl/list:block">{c.contact ? c.email : ''}</span>
                  <time dateTime={c.createdAt} className="hidden truncate text-[13px] tabular-nums text-fg-2 @2xl/list:block">
                    {ADDED.format(new Date(c.createdAt))}
                  </time>
                  <div className="flex h-8 items-center justify-end gap-1.5">
                    {bucket === 'incoming' && (
                      <>
                        <Button
                          variant="default"
                          size="sm"
                          aria-label="Accept"
                          className="relative z-10 max-md:h-10"
                          disabled={busy}
                          onClick={() => void run(c.id, () => acceptMutation.mutateAsync(c.id), true)}
                        >
                          Accept
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          aria-label="Decline"
                          className="relative z-10 max-md:h-10"
                          disabled={busy}
                          onClick={() => void run(c.id, () => removeMutation.mutateAsync(c.id), true)}
                        >
                          Decline
                        </Button>
                      </>
                    )}
                    <MenuRoot>
                      <Tooltip content="More" side="top">
                        <MenuTrigger
                          aria-label={`More for ${name}`}
                          disabled={busy}
                          className={cn(ROUND, 'transition-[opacity,background-color,color] shrink-0 text-muted-foreground opacity-0 max-md:opacity-100 hover:bg-background hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 data-[popup-open]:opacity-100 data-[popup-open]:bg-background')}
                        >
                          <MoreHorizontal className="h-4 w-4" />
                        </MenuTrigger>
                      </Tooltip>
                      <MenuContent side="bottom" align="start" sideOffset={4}>
                        {(bucket === 'incoming' || bucket === 'connected') && (
                          <MenuItem onClick={() => void run(c.id, () => blockMutation.mutateAsync(c.id), true)}>Block</MenuItem>
                        )}
                        {bucket !== 'incoming' && (
                          <MenuItem onClick={() => void run(c.id, () => removeMutation.mutateAsync(c.id), true)}>
                            {bucket === 'invited' ? 'Cancel invite' : 'Remove'}
                          </MenuItem>
                        )}
                      </MenuContent>
                    </MenuRoot>
                  </div>
                </div>
              );
            })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
