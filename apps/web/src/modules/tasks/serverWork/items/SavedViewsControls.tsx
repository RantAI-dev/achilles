import React, { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Pin, Trash2 } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { formatMutationError } from '../../../../api/errors';
import type { SavedWorkView, WorkItemsClient } from '../../../../api/clients/work/items';
import { inputClass, labelClass } from '../../registryWork/formStyles';
import {
  isWorkConflict,
  isWorkRefused,
  useIdempotencyKey,
  useWorkApi,
  workKeys,
  workReadRetry,
} from './api';
import {
  buildNewWorkView,
  buildPatchWorkView,
  InvalidExplorerError,
  type WorkViewDefinition,
} from './savedViewModel';
import { isExplorer } from '../../workQuery/validation';

async function listAllViews(
  items: WorkItemsClient,
  signal?: AbortSignal,
): Promise<SavedWorkView[]> {
  const seenCursors = new Set<string>();
  const seenIds = new Set<string>();
  const rows: SavedWorkView[] = [];
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < 200; pageIndex += 1) {
    const page = await items.listWorkViews({ limit: 100, cursor }, signal);
    for (const row of page.data) {
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      rows.push(row);
    }
    const next = page.nextCursor ?? undefined;
    if (!next) return rows;
    if (seenCursors.has(next)) throw new Error('Saved views could not be loaded safely.');
    seenCursors.add(next);
    cursor = next;
  }
  throw new Error('Saved views could not be loaded safely.');
}

interface SaveViewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (name: string) => Promise<string | null>;
}

const SaveViewDialog: React.FC<SaveViewDialogProps> = ({ open, onOpenChange, onSave }) => {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName('');
    setError('');
    setPending(false);
  }, [open]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    setError('');
    setPending(true);
    try {
      const failure = await onSave(name);
      if (failure) {
        setError(failure);
        return;
      }
      onOpenChange(false);
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Save view"
        description="Saves the current filters, query, grouping, sort, layout and columns for you only."
        className="max-w-md overflow-hidden p-0"
      >
        <form onSubmit={submit} className="flex flex-col">
          <div className="space-y-3 p-5">
            <label className={labelClass}>
              <span>View name</span>
              <input
                autoFocus
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setError('');
                }}
                placeholder="e.g. Blocked launch work"
                className={inputClass}
              />
            </label>
            {error && (
              <p
                role="alert"
                className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
              >
                {error}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={pending}
              className="max-md:h-11"
            >
              Cancel
            </Button>
            <Button type="submit" disabled={pending} className="max-md:h-11">
              {pending ? 'Saving…' : 'Save view'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};

export interface SavedViewsControlsProps {
  definition: WorkViewDefinition;
  onApply: (view: SavedWorkView) => void;
  canManage: boolean;
}

export const SavedViewsControls: React.FC<SavedViewsControlsProps> = ({
  definition,
  onApply,
  canManage,
}) => {
  const api = useWorkApi();
  const keys = useIdempotencyKey();
  const [active, setActive] = useState<{ id: string; name: string; version: number } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);

  const listQuery = useQuery(
    {
      queryKey: workKeys.workViews(api.scope),
      queryFn: ({ signal }) => listAllViews(api.items, signal),
      retry: workReadRetry(api.queryClient),
    },
    api.queryClient,
  );
  const views = listQuery.data ?? [];

  useEffect(() => {
    if (!active || !listQuery.data) return;
    if (!listQuery.data.some((view) => view.id === active.id)) setActive(null);
  }, [active, listQuery.data]);

  const refreshViews = async () => {
    await api.queryClient.invalidateQueries({ queryKey: workKeys.workViews(api.scope) });
  };

  const loadView = async (id: string) => {
    setError('');
    setNotice('');
    if (!id) {
      setActive(null);
      return;
    }
    setPending(true);
    try {
      const view = await api.items.getWorkView(id);
      onApply(view);
      setActive({ id: view.id, name: view.name, version: view.version });
    } catch (caught) {
      setError(`Could not load saved view. ${formatMutationError(caught)}`);
    } finally {
      setPending(false);
    }
  };

  const saveView = async (name: string): Promise<string | null> => {
    if (!canManage) return 'Saved views are read-only for this account.';
    if (!isExplorer(definition.explorer)) return new InvalidExplorerError().message;
    const body = buildNewWorkView(name, definition);
    if (!body.name) return 'Enter a view name.';
    if (body.name.length > 120) return 'Use a view name of 1 to 120 characters.';
    try {
      const view = await api.items.createWorkView(body, { idempotencyKey: keys.keyFor(body) });
      keys.reset();
      setActive({ id: view.id, name: view.name, version: view.version });
      await refreshViews();
      setNotice(`Saved view ${view.name}.`);
      setError('');
      return null;
    } catch (caught) {
      return formatMutationError(caught);
    }
  };

  const updateView = async () => {
    if (!active || !canManage || pending) return;
    if (!isExplorer(definition.explorer)) {
      setError(new InvalidExplorerError().message);
      return;
    }
    setPending(true);
    setError('');
    setNotice('');
    try {
      const updated = await api.items.patchWorkView(
        active.id,
        buildPatchWorkView(active.version, definition),
      );
      setActive({ id: updated.id, name: updated.name, version: updated.version });
      await refreshViews();
      setNotice(`Updated saved view ${updated.name}.`);
    } catch (caught) {
      if (isWorkConflict(caught)) {
        await refreshViews();
        try {
          const latest = await api.items.getWorkView(active.id);
          setActive({ id: latest.id, name: latest.name, version: latest.version });
        } catch {
          // The list refresh above still exposes the latest state and error.
        }
        setError(
          `${formatMutationError(caught)} Latest saved view loaded; review your settings and update again.`,
        );
      } else {
        setError(`Could not update saved view. ${formatMutationError(caught)}`);
      }
    } finally {
      setPending(false);
    }
  };

  const deleteView = async () => {
    if (!active || !canManage || pending) return;
    setPending(true);
    setError('');
    setNotice('');
    try {
      await api.items.deleteWorkView(active.id, active.version);
      setActive(null);
      await refreshViews();
      setNotice('Deleted saved view. Work items were not changed.');
    } catch (caught) {
      if (isWorkConflict(caught)) {
        await refreshViews();
        try {
          const latest = await api.items.getWorkView(active.id);
          setActive({ id: latest.id, name: latest.name, version: latest.version });
        } catch {
          // Keep the original error if the record was also removed.
        }
        setError(`${formatMutationError(caught)} Latest saved view loaded; try deleting again.`);
      } else {
        setError(`Could not delete saved view. ${formatMutationError(caught)}`);
      }
    } finally {
      setPending(false);
    }
  };

  const listRefused = listQuery.isError && isWorkRefused(listQuery.error);
  return (
    <>
      <label className="flex items-center gap-1">
        <span className="sr-only">Saved views</span>
        <select
          aria-label="Saved views"
          value={active?.id ?? ''}
          disabled={pending || listQuery.isPending}
          onChange={(event) => void loadView(event.target.value)}
          className={`${inputClass} h-8 w-auto max-w-[180px] max-md:h-11`}
        >
          <option value="">{listQuery.isPending ? 'Saved views…' : 'Saved views'}</option>
          {views.map((view) => (
            <option key={view.id} value={view.id}>
              {view.name}
            </option>
          ))}
        </select>
      </label>
      {canManage && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Save view"
          onClick={() => setSaveOpen(true)}
          disabled={pending}
          className="max-md:h-11"
        >
          <Pin className="h-3.5 w-3.5" />
          <span className="max-sm:sr-only">Save view</span>
        </Button>
      )}
      {canManage && active && (
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label="Update view"
            onClick={() => void updateView()}
            disabled={pending}
            className="max-md:h-11"
          >
            Update view
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={`Delete saved view ${active.name}`}
            onClick={() => void deleteView()}
            disabled={pending}
            className="max-md:h-11"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span className="max-sm:sr-only">Delete</span>
          </Button>
        </>
      )}
      {error && (
        <p
          role="alert"
          className="cal-tone-red basis-full rounded-md bg-[var(--ce-bg)] px-3 py-2 text-xs text-[var(--ce-text)]"
        >
          {error}
        </p>
      )}
      {listQuery.isError && !listRefused && (
        <p className="basis-full text-xs text-fg-3">
          <span role="alert">Could not load saved views. {formatMutationError(listQuery.error)}</span>{' '}
          <button
            type="button"
            onClick={() => void listQuery.refetch()}
            className="font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
          >
            Retry saved views
          </button>
        </p>
      )}
      <span aria-live="polite" aria-atomic="true" className="sr-only">
        {notice}
      </span>
      <SaveViewDialog open={saveOpen} onOpenChange={setSaveOpen} onSave={saveView} />
    </>
  );
};
