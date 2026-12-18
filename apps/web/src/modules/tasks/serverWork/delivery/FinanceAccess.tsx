import { useMemo, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useFeatureTransport } from '../../../../api/RuntimeProvider';
import {
  createWorkDeliveryClient,
  type FinanceAccessLevel,
  type ProjectFinanceAccess,
} from '../../../../api/clients/work/delivery';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import { formatMutationError } from '../../../../api/errors';
import { Button } from '../../../../components/ui/button';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { collectWorkPages } from '../pages';
import { useActiveDirectory, useDeliveryActor, useServerMutation } from './logic';
import {
  Badge,
  Field,
  FormError,
  Loading,
  QueryError,
  ReadOnlyNote,
  Section,
  inputClass,
  selectClass,
} from './ui';

function accessLabel(access: FinanceAccessLevel): string {
  return access === 'manage' ? 'Can manage' : 'Read only';
}

export function FinanceAccess({ project }: { project: WorkProject }) {
  const { scope } = useServerNavigation();
  const cache = useWorkQueryClient();
  const client = createWorkDeliveryClient(useFeatureTransport('tasks'));
  const actor = useDeliveryActor(project);
  const directory = useActiveDirectory();
  const isAdmin = !actor.isGuest && (actor.role === 'owner' || actor.role === 'admin');
  const [search, setSearch] = useState('');
  const [selectedUserId, setSelectedUserId] = useState('');
  const [access, setAccess] = useState<FinanceAccessLevel>('read');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  const grantsQuery = useQuery({
    queryKey: ['work', scope, 'financeAccess', project.id],
    queryFn: ({ signal }) =>
      collectWorkPages<ProjectFinanceAccess>(
        cursor => client.listFinanceAccess(project.id, { cursor }, signal),
        signal,
      ),
    enabled: isAdmin,
    retry: false,
  }, cache);

  const grantMutation = useServerMutation(
    (vars: { userId: string; access: FinanceAccessLevel }) =>
      client.upsertFinanceAccess(project.id, vars.userId, { access: vars.access }),
    {
      async onSuccess() {
        await cache.invalidateQueries({ queryKey: ['work'] });
        setSelectedUserId('');
        setSearch('');
        setAccess('read');
        setError('');
        setStatus('Finance access saved.');
      },
    },
  );
  const revokeMutation = useServerMutation(
    (userId: string) => client.revokeFinanceAccess(project.id, userId),
    {
      async onSuccess() {
        await cache.invalidateQueries({ queryKey: ['work'] });
        setError('');
        setStatus('Finance access revoked.');
      },
    },
  );

  const grants = grantsQuery.data ?? [];
  const nameByUser = useMemo(
    () => new Map(directory.entries.map(entry => [entry.id, entry.displayName])),
    [directory.entries],
  );
  const grantedIds = useMemo(() => new Set(grants.map(grant => grant.userId)), [grants]);
  const candidates = useMemo(() => {
    const term = search.trim().toLowerCase();
    return directory.active
      .filter(entry => entry.id !== actor.id && !grantedIds.has(entry.id))
      .filter(entry => {
        if (!term) return true;
        return (
          entry.displayName.toLowerCase().includes(term) ||
          entry.email.toLowerCase().includes(term) ||
          entry.jobTitle.toLowerCase().includes(term)
        );
      });
  }, [directory.active, actor.id, grantedIds, search]);
  const busy = grantMutation.mutation.isPending || revokeMutation.mutation.isPending;
  const mutationError = grantMutation.mutation.isError
    ? formatMutationError(grantMutation.mutation.error)
    : revokeMutation.mutation.isError
      ? formatMutationError(revokeMutation.mutation.error)
      : '';

  if (!isAdmin) return null;

  function submitGrant(event: FormEvent) {
    event.preventDefault();
    if (!selectedUserId || busy) return;
    setError('');
    setStatus('');
    void grantMutation.run({ userId: selectedUserId, access });
  }

  function changeAccess(userId: string, next: FinanceAccessLevel) {
    if (busy) return;
    setError('');
    setStatus('');
    void grantMutation.run({ userId, access: next });
  }

  function revoke(userId: string) {
    if (busy) return;
    setError('');
    setStatus('');
    void revokeMutation.run(userId);
  }

  return (
    <Section title="Finance access">
      <p className="text-xs leading-relaxed text-fg-3">
        Explicit Finance grants control budget access for every role, including project leads, admins and owners. Organization owners and admins with project access manage grants; people can only be granted if they are active, non-guest and can see this project.
      </p>
      <FormError>{error || mutationError}</FormError>
      {status && <p role="status" className="text-xs text-fg-2">{status}</p>}

      {grantsQuery.isPending ? (
        <Loading>Loading finance access…</Loading>
      ) : grantsQuery.isError ? (
        <QueryError
          label="Finance access could not be loaded."
          error={grantsQuery.error}
          retry={() => grantsQuery.refetch()}
        />
      ) : grants.length === 0 ? (
        <p className="text-sm text-fg-2">No one has explicit Finance access yet.</p>
      ) : (
        <ul aria-label="Finance grants" className="divide-y divide-border border-y border-border">
          {grants.map(grant => {
            const name = nameByUser.get(grant.userId) ?? 'Unavailable member';
            const accessId = `finance-access-${grant.userId}`;
            return (
              <li key={grant.userId} className="flex min-w-0 flex-wrap items-center gap-2 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-foreground">{name}</p>
                  {!nameByUser.has(grant.userId) && (
                    <p className="truncate text-xs text-fg-3">Not shown in the live People directory</p>
                  )}
                </div>
                <select
                  id={accessId}
                  aria-label={`Access for ${name}`}
                  className={`${selectClass} w-32`}
                  value={grant.access}
                  disabled={busy}
                  onChange={event => changeAccess(grant.userId, event.target.value as FinanceAccessLevel)}
                >
                  <option value="read">Read only</option>
                  <option value="manage">Can manage</option>
                </select>
                <Badge tone={grant.access === 'manage' ? 'green' : 'gray'}>
                  {accessLabel(grant.access)}
                </Badge>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={`Revoke finance access for ${name}`}
                  onClick={() => revoke(grant.userId)}
                >
                  Revoke
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      <form aria-label="Grant finance access" onSubmit={submitGrant} className="space-y-3 rounded-lg border border-border p-3">
        <h3 className="text-sm font-medium text-foreground">Grant Finance access</h3>
        {!directory.enabled ? (
          <ReadOnlyNote>
            The live People directory is unavailable. Finance grants need live directory access; no members are inferred.
          </ReadOnlyNote>
        ) : directory.isPending ? (
          <Loading>Loading People directory…</Loading>
        ) : directory.isError ? (
          <QueryError
            label="People directory could not be loaded."
            error={directory.error}
            retry={() => directory.refetch()}
          />
        ) : candidates.length === 0 && !selectedUserId ? (
          <p className="text-sm text-fg-2">No eligible people are left to grant.</p>
        ) : (
          <>
            <Field label="Find a person" htmlFor="finance-person-search">
              <input
                id="finance-person-search"
                type="search"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={candidates.length > 0}
                aria-controls="finance-person-list"
                aria-label="Search people"
                autoComplete="off"
                value={search}
                onChange={event => {
                  setSearch(event.target.value);
                  if (selectedUserId) setSelectedUserId('');
                }}
                placeholder="Search the live People directory"
                className={inputClass}
              />
            </Field>
            {candidates.length === 0 ? (
              <p className="text-sm text-fg-2">No people match “{search}”.</p>
            ) : (
              <div
                id="finance-person-list"
                role="listbox"
                aria-label="People"
                className="max-h-40 space-y-0.5 overflow-y-auto rounded-md border border-border p-1"
              >
                {candidates.map(entry => (
                  <button
                    key={entry.id}
                    type="button"
                    role="option"
                    aria-selected={selectedUserId === entry.id}
                    onClick={() => setSelectedUserId(entry.id)}
                    className={`w-full rounded px-2 py-1.5 text-left text-sm hover:bg-hover ${
                      selectedUserId === entry.id ? 'bg-primary/10 text-foreground' : 'text-fg-2'
                    }`}
                  >
                    <span className="block truncate font-medium text-foreground">{entry.displayName}</span>
                    <span className="block truncate text-xs text-fg-3">{entry.email}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Access" htmlFor="finance-access-level">
                <select
                  id="finance-access-level"
                  className={selectClass}
                  value={access}
                  onChange={event => setAccess(event.target.value as FinanceAccessLevel)}
                >
                  <option value="read">Read only</option>
                  <option value="manage">Can manage</option>
                </select>
              </Field>
              <div className="flex items-end">
                <Button
                  type="submit"
                  size="sm"
                  disabled={!selectedUserId || busy}
                  className="w-full"
                >
                  {grantMutation.mutation.isPending ? 'Saving…' : 'Grant access'}
                </Button>
              </div>
            </div>
          </>
        )}
      </form>
    </Section>
  );
}
