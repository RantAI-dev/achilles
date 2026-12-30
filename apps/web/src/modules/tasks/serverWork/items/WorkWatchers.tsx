import React, { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Button } from '../../../../components/ui/button';
import { Checkbox } from '../../../../components/ui/checkbox';
import { formatMutationError } from '../../../../api/errors';
import type { WorkItemDetail } from '../../../../api/clients/work/items';
import { useAchilles } from '../../../../store/AchillesContext';
import { Section } from '../../taskDetailParts';
import { useWorkApi, isGuestUser, isWorkConflict } from './api';
import { rebaseIds } from './draftRebase';
import { workKeys } from './api';
import type { PersonOption } from './people';

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

export interface WorkWatchersProps {
  detail: WorkItemDetail;
  people: readonly PersonOption[];
}

export const WorkWatchers: React.FC<WorkWatchersProps> = ({ detail, people }) => {
  const api = useWorkApi();
  const app = useAchilles();
  const isGuest = isGuestUser(app.currentUser.orgRole);
  const [selected, setSelected] = useState<string[]>(() => [...detail.watcherIds]);
  const baselineRef = useRef<string[]>([...detail.watcherIds]);
  const selectedRef = useRef<string[]>(selected);
  selectedRef.current = selected;
  const itemRef = useRef(detail.id);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const previous = baselineRef.current;
    setSelected(detail.id !== itemRef.current
      ? [...detail.watcherIds]
      : rebaseIds(selectedRef.current, previous, detail.watcherIds));
    itemRef.current = detail.id;
    baselineRef.current = [...detail.watcherIds];
  }, [detail.id, detail.version]);

  const mutation = useMutation({
    mutationFn: (userIds: string[]) =>
      api.items.replaceWorkItemWatchers(detail.id, { userIds }),
  });

  const canManage = detail.capabilities.canEdit && !detail.isArchived && !isGuest;
  const dirty = !sameIds(selected, detail.watcherIds);
  const missing = selected.filter((id) => !people.some((person) => person.id === id));

  const toggle = (userId: string, checked: boolean) => {
    setSelected((previous) =>
      checked ? [...new Set([...previous, userId])] : previous.filter((id) => id !== userId),
    );
    setError('');
    setNotice('');
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (mutation.isPending) return;
    if (!canManage) {
      setError('You cannot change watchers for this work.');
      return;
    }
    setError('');
    setNotice('');
    try {
      const result = await mutation.mutateAsync(selected);
      api.queryClient.setQueryData(
        workKeys.detail(api.scope, detail.id),
        (current: WorkItemDetail | undefined) =>
          current ? { ...current, watcherIds: result.userIds } : current,
      );
      await api.invalidate();
      setSelected([...result.userIds]);
      baselineRef.current = [...result.userIds];
      setNotice('Watchers updated.');
    } catch (caught) {
      if (isWorkConflict(caught)) {
        await api.invalidate();
        setError(
          `${formatMutationError(caught)} Latest values were loaded; review watchers and try again.`,
        );
      } else {
        setError(formatMutationError(caught));
      }
    }
  };

  return (
    <Section title="Watchers" aside={`${detail.watcherIds.length} watching`}>
      <form onSubmit={submit} noValidate className="space-y-2">
        <fieldset>
          <legend className="sr-only">Choose watchers</legend>
          <div className="max-h-52 space-y-0.5 overflow-y-auto rounded-md border border-border/70 p-1.5">
            {people.map((person) => (
              <label
                key={person.id}
                className="flex min-h-9 items-center gap-2 rounded-md px-1 text-[13px] text-foreground max-md:min-h-11"
              >
                <Checkbox
                  checked={selected.includes(person.id)}
                  disabled={!canManage || mutation.isPending}
                  onCheckedChange={(checked) => toggle(person.id, checked)}
                  aria-label={person.name}
                />
                <span className="truncate">{person.name}</span>
              </label>
            ))}
            {missing.map((id) => (
              <label
                key={id}
                className="flex min-h-9 items-center gap-2 rounded-md px-1 text-[13px] text-foreground max-md:min-h-11"
              >
                <Checkbox
                  checked
                  disabled={!canManage || mutation.isPending}
                  onCheckedChange={(checked) => toggle(id, checked)}
                  aria-label="Selected watcher"
                />
                <span className="truncate">Selected watcher</span>
              </label>
            ))}
          </div>
        </fieldset>
        {isGuest && detail.capabilities.canEdit && (
          <p className="text-[11px] text-fg-3">Guests cannot change watchers.</p>
        )}
        {error && (
          <p
            role="alert"
            className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
          >
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="text-xs text-fg-2">
            {notice}
          </p>
        )}
        {canManage && (
          <div className="flex justify-end">
            <Button
              type="submit"
              variant="outline"
              size="sm"
              disabled={!dirty || mutation.isPending}
              className="max-md:h-11"
            >
              {mutation.isPending ? 'Saving…' : 'Save watchers'}
            </Button>
          </div>
        )}
      </form>
    </Section>
  );
};
