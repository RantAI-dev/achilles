import React, { useMemo, useRef, useState } from 'react';
import { Link2 } from 'lucide-react';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { Button } from '../../../components/ui/button';
import { useAchilles } from '../../../store/AchillesContext';
import { canChangeWorkItem, canViewWorkItem } from '../connectedWork/itemRules';

interface WorkLinkDialogProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (itemId: string) => string | null;
  sourceLabel: string;
  excludeItemIds: readonly string[];
  disabledReason?: string | null;
}

export const WorkLinkDialog: React.FC<WorkLinkDialogProps> = ({
  open,
  onClose,
  onSubmit,
  sourceLabel,
  excludeItemIds,
  disabledReason,
}) => {
  const app = useAchilles();
  const { currentUser, tasks, projects, teams } = app;
  const excluded = useMemo(() => new Set(excludeItemIds), [excludeItemIds]);
  const candidates = useMemo(
    () =>
      tasks
        .filter(
          (task) =>
            !excluded.has(task.id) &&
            canViewWorkItem(currentUser, task, projects, teams) &&
            canChangeWorkItem(currentUser, task, projects, teams)
        )
        .sort((a, b) => {
          const left = a.key ?? a.title;
          const right = b.key ?? b.title;
          return left.localeCompare(right) || a.id.localeCompare(b.id);
        }),
    [tasks, excluded, currentUser, projects, teams]
  );
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState(candidates[0]?.id ?? '');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const busyRef = useRef(false);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return candidates;
    return candidates.filter(
      (task) =>
        task.title.toLowerCase().includes(needle) ||
        (task.key ?? '').toLowerCase().includes(needle)
    );
  }, [candidates, query]);
  const selectedVisible = filtered.some((task) => task.id === selectedId);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (busyRef.current || disabledReason) return;
    const target = filtered.find((task) => task.id === selectedId);
    if (!target) {
      setError('Choose a work item to link.');
      return;
    }
    busyRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const message = onSubmit(target.id);
      if (message) setError(message);
    } finally {
      busyRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !submitting && onClose()}>
      <DialogContent
        title="Link existing work"
        description="Linking does not grant access to either side."
      >
        <form className="space-y-3 p-4" onSubmit={submit}>
          <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
            <Link2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <div className="min-w-0">
              <p className="truncate font-medium text-foreground">{sourceLabel}</p>
              <p className="text-muted-foreground">
                Only a link is kept. The work item and the source stay unchanged.
              </p>
            </div>
          </div>
          {disabledReason && (
            <p role="status" className="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
              {disabledReason}
            </p>
          )}
          {candidates.length === 0 ? (
            <p className="rounded-md border border-dashed border-border bg-muted/20 px-3 py-4 text-center text-sm text-muted-foreground">
              No editable work to link.
            </p>
          ) : (
            <>
              <label className="block text-xs font-medium text-muted-foreground">
                Search work
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search by key or title"
                  className="mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
                />
              </label>
              {filtered.length === 0 ? (
                <p className="rounded-md border border-dashed border-border bg-muted/20 px-3 py-4 text-center text-sm text-muted-foreground">
                  No work matches your search.
                </p>
              ) : (
                <fieldset className="max-h-64 space-y-1 overflow-y-auto">
                  <legend className="sr-only">Available work</legend>
                  {filtered.map((task) => {
                    const project = task.projectId
                      ? app.projects.find((row) => row.id === task.projectId)
                      : undefined;
                    const key = task.id;
                    return (
                      <label
                        key={key}
                        className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md px-2 py-2 text-sm hover:bg-accent"
                      >
                        <input
                          type="radio"
                          name="link-existing-work"
                          value={key}
                          checked={selectedId === key}
                          onChange={() => {
                            setSelectedId(key);
                            setError(null);
                          }}
                          className="mt-0.5 accent-primary"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium text-foreground">
                            {task.key ? `${task.key} · ${task.title}` : task.title}
                          </span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {project ? project.name : 'No project'} · {task.completed || task.status === 'done' ? 'Done' : 'Open'}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </fieldset>
              )}
            </>
          )}
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="md" onClick={onClose} disabled={submitting}>
              Cancel
            </Button>
            <Button
              variant="default"
              size="md"
              type="submit"
              disabled={!selectedVisible || submitting || Boolean(disabledReason)}
            >
              {submitting ? 'Linking…' : 'Link work'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
