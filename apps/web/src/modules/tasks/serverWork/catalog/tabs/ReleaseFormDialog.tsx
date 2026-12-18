import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../../api/errors';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';
import type { ReleaseDetail } from '../client';
import {
  useCatalogApi,
  useIdempotencyKey,
  useProductWorkQuery,
  useProjectsQuery,
} from '../data';
import { useDirectoryIdentity } from '../../contexts/identity';
import {
  Badge,
  CheckboxRow,
  Field,
  InlineAlert,
  PRIORITY_TONE,
  dialogContentClass,
  formatOn,
  inputClass,
  selectClass,
  textareaClass,
} from '../ui';

export function ReleaseFormDialog({
  product,
  editing,
  onClose,
  onSaved,
}: {
  product: WorkProduct;
  editing?: ReleaseDetail;
  onClose: () => void;
  onSaved: (release: ReleaseDetail) => void;
}) {
  const { catalog, invalidate } = useCatalogApi();
  const { currentUser, users, activeUsers } = useDirectoryIdentity();
  const keys = useIdempotencyKey();
  const workQuery = useProductWorkQuery(product.id);
  const projectsQuery = useProjectsQuery();
  const [name, setName] = useState(editing?.name ?? '');
  const [ownerId, setOwnerId] = useState(editing?.ownerId ?? product.ownerId ?? currentUser.id);
  const [plannedOn, setPlannedOn] = useState(editing?.plannedOn ?? '');
  const [notes, setNotes] = useState(editing?.notes ?? '');
  const [itemIds, setItemIds] = useState<string[]>([...(editing?.itemIds ?? [])]);
  const [itemSearch, setItemSearch] = useState('');
  const [version, setVersion] = useState(editing?.version ?? 0);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const ownerOptions = useMemo(() => {
    if (activeUsers.some((user) => user.id === ownerId)) return activeUsers;
    const current = users.find((user) => user.id === ownerId);
    return current ? [current, ...activeUsers.filter((user) => user.id !== current.id)] : activeUsers;
  }, [activeUsers, users, ownerId]);

  const projectMap = useMemo(
    () => new Map((projectsQuery.data ?? []).map((project) => [project.id, project])),
    [projectsQuery.data],
  );
  const activeProjectIds = useMemo(
    () =>
      new Set(
        (projectsQuery.data ?? [])
          .filter((project) => project.state !== 'archived')
          .map((project) => project.id),
      ),
    [projectsQuery.data],
  );
  const eligibleWork = useMemo(
    () =>
      (workQuery.data ?? [])
        .filter((item) => !item.isArchived && item.typeKey !== 'epic')
        .filter((item) => !projectsQuery.isSuccess || !item.projectId || activeProjectIds.has(item.projectId))
        .slice()
        .sort((a, b) => a.key.localeCompare(b.key) || a.id.localeCompare(b.id)),
    [workQuery.data, projectsQuery.isSuccess, activeProjectIds],
  );
  const term = itemSearch.trim().toLowerCase();
  const shownWork = eligibleWork.filter(
    (item) => !term || item.key.toLowerCase().includes(term) || item.title.toLowerCase().includes(term),
  );
  const toggleItem = (id: string, checked: boolean) =>
    setItemIds((prev) => (checked ? [...new Set([...prev, id])] : prev.filter((entry) => entry !== id)));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    if (!name.trim()) {
      setError('Enter a release name or version.');
      return;
    }
    if (itemIds.length === 0) {
      setError('Select one or more work items for this release.');
      return;
    }
    setError(null);
    setPending(true);
    try {
      if (editing) {
        const body = {
          expectedVersion: version,
          name: name.trim(),
          ownerId,
          plannedOn: plannedOn || null,
          notes: notes.trim(),
          itemIds,
        };
        try {
          const updated = await catalog.updateRelease(editing.id, body);
          void invalidate();
          onSaved(updated);
        } catch (err) {
          if (isApiError(err, 'conflict')) {
            const latest = await catalog.getRelease(editing.id);
            setVersion(latest.version);
            void invalidate();
            setError('This release changed. The latest version is loaded; review your draft and save again.');
          } else {
            throw err;
          }
        }
      } else {
        const body = {
          name: name.trim(),
          ownerId,
          plannedOn: plannedOn || null,
          notes: notes.trim(),
          itemIds,
        };
        try {
          const created = await catalog.createRelease(product.id, body, keys.keyFor(body));
          keys.reset();
          void invalidate();
          onSaved(created);
        } catch (err) {
          if (isApiError(err, 'conflict')) {
            setError('A release with this name already exists, or a selected item no longer contributes to this product.');
            void invalidate();
          } else {
            throw err;
          }
        }
      }
    } catch (err) {
      setError(formatUserFacingError(err, 'The release could not be saved. Try again.'));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title={editing ? 'Edit release' : 'Plan release'}
        description="Draft a version with its owner, planned date and explicit work scope. Review readiness before confirming."
        className={dialogContentClass}
      >
        <form aria-label={editing ? 'Edit release' : 'Plan release'} onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <Field label="Version or release name" htmlFor="release-name">
              <input id="release-name" value={name} disabled={pending} maxLength={120} placeholder="e.g. 1.8" onChange={(e) => setName(e.target.value)} className={inputClass} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Release lead" htmlFor="release-owner">
                <select id="release-owner" value={ownerId} disabled={pending} onChange={(e) => setOwnerId(e.target.value)} className={selectClass}>
                  {ownerOptions.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
                </select>
              </Field>
              <Field label="Planned date" htmlFor="release-planned">
                <input id="release-planned" type="date" value={plannedOn} disabled={pending} onChange={(e) => setPlannedOn(e.target.value)} className={inputClass} />
              </Field>
            </div>
            <Field label="Release notes" htmlFor="release-notes">
              <textarea id="release-notes" value={notes} disabled={pending} onChange={(e) => setNotes(e.target.value)} className={textareaClass} />
            </Field>
            <fieldset className="space-y-2 rounded-md border border-border p-2">
              <legend className="px-1 text-xs font-medium text-fg-2">
                Work included <span className="font-normal tabular-nums text-fg-3">({itemIds.length} selected)</span>
              </legend>
              <label className="relative block px-1">
                <Search className="pointer-events-none absolute left-3.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" aria-hidden="true" />
                <input
                  type="search"
                  value={itemSearch}
                  aria-label="Search release work"
                  placeholder="Search key or title"
                  disabled={pending}
                  onChange={(e) => setItemSearch(e.target.value)}
                  className={`${inputClass} pl-8`}
                />
              </label>
              {workQuery.isPending ? (
                <p className="px-2 py-1 text-xs text-fg-3">Loading product work…</p>
              ) : workQuery.isError ? (
                <p role="alert" className="px-2 py-1 text-xs text-destructive">Product work could not be loaded.</p>
              ) : shownWork.length === 0 ? (
                <p className="px-2 py-1 text-xs text-fg-3">No eligible product work matches.</p>
              ) : (
                <div className="max-h-56 overflow-y-auto">
                  {shownWork.map((item) => {
                    const project = item.projectId ? projectMap.get(item.projectId) : undefined;
                    return (
                      <CheckboxRow
                        key={item.id}
                        id={`release-item-${item.id}`}
                        checked={itemIds.includes(item.id)}
                        disabled={pending}
                        onChange={(checked) => toggleItem(item.id, checked)}
                      >
                        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="truncate font-medium"><span className="mr-1.5 text-xs tabular-nums text-fg-3">{item.key}</span>{item.title}</span>
                          <Badge tone={item.category === 'done' ? 'green' : PRIORITY_TONE[item.priority] ?? 'gray'}>
                            {item.category}
                          </Badge>
                        </span>
                        <span className="block text-[11px] text-fg-3">
                          {project ? `${project.name}${project.state === 'archived' ? ' · Archived' : ''} · ` : ''}
                          {item.dueOn ? `Due ${formatOn(item.dueOn)}` : 'No due date'}
                          {item.isBlocked ? ' · Blocked' : ''}
                        </span>
                      </CheckboxRow>
                    );
                  })}
                </div>
              )}
              <p className="px-2 text-[11px] text-fg-3">
                Epics are excluded. Every included item must pass server readiness before a release can be confirmed.
              </p>
            </fieldset>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button type="submit" size="sm" disabled={pending}>
              {pending ? 'Saving…' : editing ? 'Save release' : 'Create release'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
