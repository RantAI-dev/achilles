import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useFeatureTransport } from '../../api/RuntimeProvider';
import {
  listRemainingDirectGrantsPage,
  removeAllRemainingDirectGrants,
  type RemainingDirectGrantResponse,
} from '../../api/clients/workspace';
import { formatMutationError } from '../../api/errors';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/dialog';

/** One person in one Space whose direct grants may remain after a membership removal. */
export interface RemainingGrantsTarget {
  spaceId: string;
  spaceName: string;
  userId: string;
  displayName: string;
}

/** A Space row as the target builder reads it (a `SpaceResponse` fits). */
export interface RemainingGrantsSpace {
  id: string;
  name: string;
  teamId?: string | null;
  visibility: string;
  access: { canManage: boolean };
}

/**
 * The cleanup targets after team members were removed: every removed person in every
 * team Space of this team the caller manages. `null` when none applies, so the caller
 * closes without a list and without an error.
 */
export function remainingGrantsTargetsForTeam(
  teamId: string,
  removedUserIds: readonly string[],
  spaces: readonly RemainingGrantsSpace[],
  nameOf: (userId: string) => string | undefined,
): RemainingGrantsTarget[] | null {
  const managed = spaces.filter(
    (s) => s.visibility === 'team' && s.teamId === teamId && s.access.canManage,
  );
  if (removedUserIds.length === 0 || managed.length === 0) return null;
  return removedUserIds.flatMap((userId) =>
    managed.map((s) => ({
      spaceId: s.id,
      spaceName: s.name,
      userId,
      displayName: nameOf(userId) ?? 'This person',
    })),
  );
}

interface RemainingDirectGrantsDialogProps {
  open: boolean;
  targets: RemainingGrantsTarget[];
  onOpenChange: (open: boolean) => void;
  /** While the (invisible) first load runs, so a parent dialog can hold its own actions. */
  onLoadingChange?: (loading: boolean) => void;
}

interface GroupState {
  target: RemainingGrantsTarget;
  status: 'loading' | 'error' | 'done';
  grants: RemainingDirectGrantResponse[];
  error: string | null;
}

type Phase = 'list' | 'removing' | 'done';

/** The one sentence every state keeps: what removing these grants does not decide. */
const STILL_ACCESS =
  'Removing these direct grants does not remove access through a group or team, the Space or company default, a share link, or files the person owns.';

const PAGE_SIZE = 100;

function keyOfTargets(targets: readonly RemainingGrantsTarget[]): string {
  return targets.map((target) => `${target.spaceId}:${target.userId}`).join('\n');
}

function roleLabel(role: string): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}

export const RemainingDirectGrantsDialog: React.FC<RemainingDirectGrantsDialogProps> = ({
  open,
  targets,
  onOpenChange,
  onLoadingChange,
}) => {
  const transport = useFeatureTransport('workspace');
  const [groups, setGroups] = useState<GroupState[]>([]);
  const [phase, setPhase] = useState<Phase>('list');
  const [removedTotal, setRemovedTotal] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const headingRef = useRef<HTMLSpanElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const onLoadingChangeRef = useRef(onLoadingChange);
  onLoadingChangeRef.current = onLoadingChange;
  // Loads are sequenced: only the newest load may change groups, visibility, or close the
  // dialog. A target added (or the dialog closed) meanwhile supersedes the older load.
  const loadSeqRef = useRef(0);
  const groupSeqRef = useRef(new Map<string, number>());
  // Parents rebuild the targets array on their own renders; the load keys on its content,
  // and the transport is read through a ref, so a parent render never reloads the dialog.
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  const targetsKey = keyOfTargets(targets);
  // While a removal runs it is the only loader: people added meanwhile are picked up by its
  // own reload. Two loaders would supersede each other without end. A close ends the run.
  const removalRef = useRef<object | null>(null);

  const loadGroup = useCallback(async (target: RemainingGrantsTarget): Promise<GroupState> => {
    try {
      const grants: RemainingDirectGrantResponse[] = [];
      let cursor: string | null = null;
      let page = await listRemainingDirectGrantsPage(transportRef.current, target.spaceId, target.userId, cursor, PAGE_SIZE);
      grants.push(...page.data);
      while ((page.nextCursor ?? null) !== null) {
        cursor = page.nextCursor ?? null;
        page = await listRemainingDirectGrantsPage(transportRef.current, target.spaceId, target.userId, cursor, PAGE_SIZE);
        grants.push(...page.data);
      }
      return { target, status: 'done', grants, error: null };
    } catch (err) {
      return { target, status: 'error', grants: [], error: formatMutationError(err) };
    }
  }, []);

  const loadAll = useCallback(
    async (list: RemainingGrantsTarget[]): Promise<GroupState[] | null> => {
      const seq = ++loadSeqRef.current;
      setGroups(list.map((target) => ({ target, status: 'loading' as const, grants: [], error: null })));
      const loaded = await Promise.all(list.map((target) => loadGroup(target)));
      if (seq !== loadSeqRef.current) return null;
      setGroups(loaded);
      return loaded;
    },
    [loadGroup],
  );

  // Load first, open second: the dialog only becomes visible once there is something to
  // show (a grant, or a failed list to retry). With nothing remaining it never opens, so
  // the common case has no flash and focus never leaves wherever the removal left it.
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!open) {
      removalRef.current = null;
      loadSeqRef.current += 1;
      setVisible(false);
      onLoadingChangeRef.current?.(false);
      return;
    }
    if (removalRef.current) return;
    setPhase('list');
    setRemovedTotal(0);
    setNotice(null);
    setRemoveError(null);
    setVisible(false);
    onLoadingChangeRef.current?.(true);
    void loadAll(targetsRef.current).then((loaded) => {
      if (loaded === null) return;
      onLoadingChangeRef.current?.(false);
      const total = loaded.reduce((sum, group) => sum + group.grants.length, 0);
      const anyError = loaded.some((group) => group.status === 'error');
      if (total > 0 || anyError) {
        setVisible(true);
      } else {
        onOpenChangeRef.current(false);
      }
    });
  }, [open, targetsKey, loadAll]);

  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(() => headingRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [visible]);

  const totalGrants = groups.reduce((sum, group) => sum + group.grants.length, 0);

  useEffect(() => {
    if (phase === 'done') closeRef.current?.focus();
  }, [phase]);

  // Ends a removal with a reload of the targets as they are now, again when someone was
  // added while it loaded. Null when the dialog closed, so nothing of this run is shown.
  const reloadAndEnd = async (run: object): Promise<GroupState[] | null> => {
    while (removalRef.current === run) {
      const list = targetsRef.current;
      const reloaded = await loadAll(list);
      if (reloaded === null || removalRef.current !== run) return null;
      if (keyOfTargets(targetsRef.current) === keyOfTargets(list)) {
        removalRef.current = null;
        return reloaded;
      }
    }
    return null;
  };

  const handleRemoveAll = async () => {
    if (removalRef.current) return;
    const run = {};
    removalRef.current = run;
    setPhase('removing');
    setRemoveError(null);
    setNotice(null);
    try {
      let removed = 0;
      let stuck = false;
      // Only groups whose list loaded take part: a Space whose list failed keeps its
      // grants (and its Retry) instead of blocking or silently joining the removal.
      const loadedTargets = groups.filter((group) => group.status === 'done').map((group) => group.target);
      for (const target of loadedTargets) {
        let cursor: string | null = null;
        for (;;) {
          const outcome = await removeAllRemainingDirectGrants(transport, target.spaceId, target.userId, cursor);
          removed += outcome.removedCount;
          const next = outcome.nextCursor ?? null;
          if (next === null) break;
          // No progress: the budget returned the cursor it was given (a locked asset can
          // do that forever). Stop and say so instead of calling again without end.
          if (outcome.removedCount === 0 && next === cursor) {
            stuck = true;
            break;
          }
          cursor = next;
        }
        if (stuck) break;
      }
      const reloaded = await reloadAndEnd(run);
      if (reloaded === null) return;
      setRemovedTotal(removed);
      if (stuck) {
        setRemoveError('Some direct grants could not be removed.');
        setPhase('list');
        return;
      }
      const remaining = reloaded.reduce((sum, group) => sum + group.grants.length, 0);
      const allLoaded = reloaded.every((group) => group.status === 'done');
      if (remaining === 0 && allLoaded) {
        setPhase('done');
      } else {
        setNotice(
          remaining > 0
            ? `Removed ${removed} direct ${removed === 1 ? 'grant' : 'grants'}. ${remaining} still ${remaining === 1 ? 'remains' : 'remain'}.`
            : `Removed ${removed} direct ${removed === 1 ? 'grant' : 'grants'}.`,
        );
        setPhase('list');
      }
    } catch (err) {
      // Reload so the counts on the button match what the server still holds.
      const reloaded = await reloadAndEnd(run);
      if (reloaded === null) return;
      setRemoveError(formatMutationError(err));
      setPhase('list');
    }
  };

  const retryGroup = (target: RemainingGrantsTarget) => {
    const key = `${target.spaceId}:${target.userId}`;
    const seq = (groupSeqRef.current.get(key) ?? 0) + 1;
    groupSeqRef.current.set(key, seq);
    const loadSeq = loadSeqRef.current;
    setGroups((prev) =>
      prev.map((group) =>
        group.target === target ? { ...group, status: 'loading' as const, error: null } : group,
      ),
    );
    void loadGroup(target).then((loaded) => {
      if (groupSeqRef.current.get(key) !== seq || loadSeqRef.current !== loadSeq) return;
      setGroups((prev) => prev.map((group) => (group.target === target ? loaded : group)));
    });
  };

  const requestClose = (next: boolean) => {
    if (!next && phase === 'removing') return;
    onOpenChange(next);
  };

  return (
    <Dialog open={open && visible} onOpenChange={requestClose}>
      <DialogContent className="max-w-md p-0 overflow-hidden max-h-[88vh] flex flex-col" showCloseButton={false}>
        <div className="flex flex-col min-h-0 max-h-[88vh]">
          <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3 shrink-0">
            <div className="min-w-0">
              <DialogTitle className="truncate">
                <span ref={headingRef} tabIndex={-1} className="outline-none">
                  {phase === 'done' ? 'Direct grants removed' : 'Direct grants still held'}
                </span>
              </DialogTitle>
              <DialogDescription className="mt-0.5">
                {phase === 'done'
                  ? `Removed ${removedTotal} direct ${removedTotal === 1 ? 'grant' : 'grants'}. ${STILL_ACCESS}`
                  : STILL_ACCESS}
              </DialogDescription>
            </div>
            <DialogClose disabled={phase === 'removing'} />
          </div>

          {phase === 'done' ? (
            <div className="p-5 flex items-center justify-end gap-2 shrink-0">
              <Button ref={closeRef} type="button" variant="default" size="sm" onClick={() => onOpenChange(false)}>
                Close
              </Button>
            </div>
          ) : (
            <>
              <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
                {notice && (
                  <p role="status" className="text-xs text-muted-foreground">
                    {notice}
                  </p>
                )}
                {removeError && (
                  <div className="space-y-1">
                    <p role="alert" className="text-xs text-destructive font-medium">
                      {removeError}
                    </p>
                    <button
                      type="button"
                      onClick={() => void handleRemoveAll()}
                      className="text-xs font-medium text-primary hover:underline cursor-pointer"
                    >
                      Try removing again
                    </button>
                  </div>
                )}
                {groups.map((group) => (
                  <div key={`${group.target.spaceId}:${group.target.userId}`} className="space-y-1.5">
                    <p className="text-xs font-medium text-foreground truncate" title={`${group.target.displayName} — ${group.target.spaceName}`}>
                      {group.target.displayName} — {group.target.spaceName}
                    </p>
                    {group.status === 'loading' && (
                      <p role="status" className="text-xs text-muted-foreground">
                        Loading direct grants…
                      </p>
                    )}
                    {group.status === 'error' && (
                      <div className="space-y-1">
                        <p role="alert" className="text-xs text-destructive font-medium">
                          {group.error}
                        </p>
                        <button
                          type="button"
                          onClick={() => retryGroup(group.target)}
                          className="text-xs font-medium text-primary hover:underline cursor-pointer"
                        >
                          Try again
                        </button>
                      </div>
                    )}
                    {group.status === 'done' && group.grants.length > 0 && (
                      <ul className="rounded-lg border border-border divide-y divide-border max-h-56 overflow-y-auto">
                        {group.grants.map((grant) => (
                          <li key={grant.grantId} className="flex items-center gap-2 px-3 py-2 min-w-0">
                            <span className="text-sm text-foreground truncate flex-1 min-w-0" title={grant.assetTitle}>
                              {grant.assetTitle}
                            </span>
                            <span className="rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground shrink-0">
                              {roleLabel(grant.role)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
                {phase === 'removing' && (
                  <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
                    Removing direct grants…
                  </p>
                )}
              </div>

              <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={phase === 'removing'}
                  onClick={() => onOpenChange(false)}
                >
                  Keep
                </Button>
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={phase === 'removing' || totalGrants === 0}
                  onClick={() => void handleRemoveAll()}
                >
                  {phase === 'removing' ? 'Removing…' : `Remove all (${totalGrants})`}
                </Button>
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};
