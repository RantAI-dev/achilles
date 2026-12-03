import React, { useId, useMemo, useState } from 'react';
import { Globe, UserPlus } from 'lucide-react';
import type { ExternalContact } from '../../api/clients/contacts';
import {
  useAcceptExternalContact,
  useBlockExternalContact,
  useExternalContacts,
  useRemoveExternalContact,
  useRequestExternalContact,
} from '../../api/queries/useContacts';
import { Button } from '../../components/ui/button';
import { formatMutationError } from './contactsAccess';

export function filterExternalContacts(
  contacts: readonly ExternalContact[],
  search: string
): ExternalContact[] {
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

function statusLabel(contact: ExternalContact): string {
  if (contact.status === 'pending') {
    return contact.direction === 'incoming' ? 'Incoming request' : 'Pending';
  }
  if (contact.status === 'accepted') return 'Accepted';
  return 'Blocked';
}

function statusBadgeClass(status: ExternalContact['status']): string {
  if (status === 'accepted') {
    return 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
  }
  if (status === 'blocked') {
    return 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300';
  }
  return 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300';
}

export function ExternalContactsTab({ search = '' }: { search?: string } = {}) {
  const emailInputId = useId();
  const [email, setEmail] = useState('');
  const [requestError, setRequestError] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [pendingRowId, setPendingRowId] = useState<string | null>(null);

  const { data: contacts = [], isLoading, error: loadError } = useExternalContacts();
  const requestMutation = useRequestExternalContact();
  const acceptMutation = useAcceptExternalContact();
  const blockMutation = useBlockExternalContact();
  const removeMutation = useRemoveExternalContact();

  const visibleContacts = useMemo(
    () => filterExternalContacts(contacts, search),
    [contacts, search]
  );

  const handleRequestSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = email.trim();
    if (!trimmed) return;
    setRequestError(null);
    try {
      await requestMutation.mutateAsync({ email: trimmed });
      setEmail('');
    } catch (err) {
      setRequestError(formatMutationError(err));
    }
  };

  const runRowAction = async (id: string, action: () => Promise<unknown>) => {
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
      setRowErrors((prev) => ({ ...prev, [id]: formatMutationError(err) }));
    } finally {
      setPendingRowId((current) => (current === id ? null : current));
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Globe className="h-4 w-4 text-primary" />
          <h2 className="text-base font-semibold text-foreground">
            External Contacts (Workspace Guests &amp; Vendors)
          </h2>
        </div>
        <span className="text-xs font-mono text-muted-foreground tabular-nums">
          {visibleContacts.length} external
        </span>
      </div>

      <form
        noValidate
        onSubmit={handleRequestSubmit}
        className="rounded-lg border border-border bg-card p-4 space-y-2"
      >
        <label
          htmlFor={emailInputId}
          className="block text-xs font-medium text-muted-foreground"
        >
          Email address
        </label>
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <input
            id={emailInputId}
            type="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (requestError) setRequestError(null);
            }}
            placeholder="name@partner.test"
            className="flex-1 h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
          />
          <Button
            type="submit"
            variant="default"
            size="md"
            disabled={requestMutation.isPending || !email.trim()}
          >
            <UserPlus className="h-4 w-4" />
            <span>Send request</span>
          </Button>
        </div>
        {requestError && (
          <p role="alert" className="text-xs text-destructive">
            {requestError}
          </p>
        )}
      </form>

      <div className="rounded-lg border border-border bg-card overflow-hidden">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-border bg-muted/30 text-xs font-medium text-muted-foreground">
              <th className="px-4 py-2.5">Contact</th>
              <th className="px-4 py-2.5">Status</th>
              <th className="px-4 py-2.5 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {isLoading ? (
              <tr>
                <td colSpan={3} className="py-10 text-center text-sm text-muted-foreground">
                  Loading external contacts...
                </td>
              </tr>
            ) : loadError ? (
              <tr role="alert">
                <td colSpan={3} className="py-10 text-center text-sm text-destructive">
                  {formatMutationError(loadError)}
                </td>
              </tr>
            ) : visibleContacts.length === 0 ? (
              <tr>
                <td colSpan={3} className="py-10 text-center text-sm text-muted-foreground">
                  {search.trim()
                    ? `No external contacts match “${search}”.`
                    : 'No external contacts yet.'}
                </td>
              </tr>
            ) : (
              visibleContacts.map((c) => {
                const isRowPending = pendingRowId === c.id;
                const showAccept = c.direction === 'incoming' && c.status === 'pending';
                const showBlock =
                  (c.direction === 'incoming' && c.status === 'pending') ||
                  c.status === 'accepted';
                const rowError = rowErrors[c.id];

                return (
                  <tr key={c.id} className="hover:bg-muted/25 transition-colors">
                    <td className="px-4 py-3.5 align-top">
                      <div className="space-y-0.5">
                        {c.contact && (
                          <>
                            <p className="text-sm font-semibold text-foreground">
                              {c.contact.displayName}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {c.contact.organizationName}
                            </p>
                          </>
                        )}
                        <p className="text-xs font-mono text-muted-foreground">{c.email}</p>
                        {rowError && (
                          <p role="alert" className="pt-1 text-xs text-destructive">
                            {rowError}
                          </p>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3.5 align-middle">
                      <span
                        className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${statusBadgeClass(c.status)}`}
                      >
                        {statusLabel(c)}
                      </span>
                    </td>
                    <td className="px-4 py-3.5 align-middle">
                      <div className="flex items-center justify-end gap-1.5 flex-wrap">
                        {showAccept && (
                          <Button
                            variant="default"
                            size="sm"
                            disabled={isRowPending}
                            onClick={() => runRowAction(c.id, () => acceptMutation.mutateAsync(c.id))}
                          >
                            Accept
                          </Button>
                        )}
                        {showBlock && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={isRowPending}
                            onClick={() => runRowAction(c.id, () => blockMutation.mutateAsync(c.id))}
                          >
                            Block
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={isRowPending}
                          onClick={() => runRowAction(c.id, () => removeMutation.mutateAsync(c.id))}
                        >
                          Remove
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
