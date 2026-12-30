import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import type { ProjectControls } from '../../../../api/clients/work/delivery';
import { useAccess } from '../../../../api/AccessProvider';
import { useSession } from '../../../../auth/SessionContext';
import { isApiError } from '../../../../api/errors';
import { useDirectory } from '../../../../api/queries/useContacts';
import type { DirectoryEntryResponse } from '../../../../api/clients/contacts';
import { randomUuid } from '../../../../lib/randomUuid';
import { useActingCaller } from '../../../../store/useActingCaller';
import { useAchilles } from '../../../../store/AchillesContext';
import { useWorkQueryClient } from '../navigation';
import { useUnknownName } from '../unknownName';

export interface DeliveryActor {
  id: string;
  role: string;
  isGuest: boolean;
  isLead: boolean;
  isManager: boolean;
  canReopen: boolean;
}

export function useDeliveryActor(project: WorkProject): DeliveryActor {
  const acting = useActingCaller();
  const session = useSession();
  const app = useAchilles();
  const role = session.me?.organization.role ?? app.currentUser?.orgRole ?? 'member';
  const id = acting?.id || app.currentUser?.id || '';
  const isGuest = acting?.isGuest || role === 'guest';
  const isAdmin = role === 'owner' || role === 'admin';
  const isLead = Boolean(id) && project.leadId === id;
  return {
    id,
    role,
    isGuest,
    isLead,
    isManager: !isGuest && (isLead || isAdmin),
    canReopen: !isGuest && (isLead || isAdmin),
  };
}

export interface DirectoryState {
  enabled: boolean;
  entries: DirectoryEntryResponse[];
  active: DirectoryEntryResponse[];
  isPending: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => unknown;
  nameOf: (id?: string | null) => string;
}

/** Reads the live People directory through the contacts transport; never invents names from seeds. */
export function useActiveDirectory(): DirectoryState {
  const access = useAccess();
  const enabled = access.canAccess('contacts');
  const query = useDirectory({ enabled });
  const entries = query.data ?? [];
  const active = entries.filter(entry => entry.role !== 'guest');
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const unknown = useUnknownName();
  const nameOf = useCallback((id?: string | null) => {
    if (!id) return 'Not set';
    return byId.get(id)?.displayName ?? unknown;
  }, [entries, unknown]);
  return {
    enabled,
    entries,
    active,
    isPending: enabled && query.isPending,
    isError: enabled && query.isError,
    error: query.error,
    refetch: query.refetch,
    nameOf,
  };
}

export function useLatestVersion(project: WorkProject, controls?: ProjectControls): number {
  return Math.max(project.version, controls?.version ?? 0);
}

/** One stable key per logical body; edits make a new operation, retries of the same body reuse it. */
export function useOperationKey() {
  const current = useRef<{ signature: string; key: string } | null>(null);
  const keyFor = useCallback((signature: string) => {
    if (!current.current || current.current.signature !== signature) {
      current.current = { signature, key: randomUuid() };
    }
    return current.current.key;
  }, []);
  const clear = useCallback(() => {
    current.current = null;
  }, []);
  return { keyFor, clear };
}

export function useServerMutation<TData, TVars>(
  fn: (vars: TVars) => Promise<TData>,
  options: {
    onSuccess?: (data: TData, vars: TVars) => void | Promise<void>;
    onError?: (error: unknown) => void;
    /** Only a refused version, never another failure. `refresh` settles when it has been read again. */
    onConflict?: (refresh: Promise<unknown>) => void;
  } = {},
) {
  const cache = useWorkQueryClient();
  const mutation = useMutation<TData, Error, TVars>({
    mutationFn: vars => fn(vars),
    onSuccess: async (data, vars) => {
      // Read again before the form closes, so that opening it again holds the saved version.
      await cache.invalidateQueries({ queryKey: ['work'] });
      await options.onSuccess?.(data, vars);
    },
    onError: error => {
      const refresh = cache.invalidateQueries({ queryKey: ['work'] });
      if (isApiError(error) && (error.status === 409 || error.code === 'conflict')) {
        options.onConflict?.(refresh);
      }
      options.onError?.(error);
    },
  }, cache);
  const busy = useRef(false);
  const run = useCallback(async (vars: TVars): Promise<TData | undefined> => {
    if (busy.current) return undefined;
    busy.current = true;
    try {
      return await mutation.mutateAsync(vars);
    } catch {
      return undefined;
    } finally {
      busy.current = false;
    }
  }, [mutation]);
  return { mutation, run };
}

export function useLifecycleProject(project: WorkProject, scope: string) {
  const [override, setOverride] = useState<WorkProject | null>(null);
  useEffect(() => {
    setOverride(null);
  }, [scope, project.id]);
  const active = override && override.version >= project.version ? override : project;
  const apply = useCallback((next: WorkProject) => setOverride(next), []);
  return { project: active, apply };
}

export function moneyFromInput(raw: string): { amount?: number; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: 'Enter an amount.' };
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) {
    return { error: 'Use a non-negative number with up to 2 decimal places.' };
  }
  const [whole, fraction = ''] = trimmed.split('.');
  if (whole.length > 12) return { error: 'Amount is too large.' };
  const amount = Number(whole) * 100 + Number((fraction + '00').slice(0, 2));
  if (!Number.isSafeInteger(amount)) return { error: 'Amount is too large.' };
  return { amount };
}

export function moneyToInput(amount: number): string {
  if (amount % 100 === 0) return String(amount / 100);
  return (amount / 100).toFixed(2).replace(/0$/, '');
}

export function formatMoney(money?: { amount: number; currency: string } | null): string {
  if (!money) return '—';
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: money.currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(money.amount / 100);
  } catch {
    return `${money.currency} ${(money.amount / 100).toFixed(2)}`;
  }
}

export const HEALTH_LABELS: Record<string, string> = {
  archived: 'Archived',
  accepted: 'Accepted',
  at_risk: 'At risk',
  planning: 'Planning',
  complete: 'Complete',
  ready_to_launch: 'Ready to launch',
  on_track: 'On track',
};

export const HEALTH_REASONS: Record<string, string> = {
  overdue_task: 'Overdue task: open work is past its due date.',
  blocked_task: 'Blocked task: open work is waiting on a prerequisite.',
  overdue_milestone: 'Overdue milestone: a required milestone is past its target date.',
  target_exceeded: 'Target exceeded: open work falls after the project target.',
  due_after_publish: 'Due after publish: a deliverable is due after its publication date.',
  high_risk: 'High risk: a high-severity risk is still open.',
  budget_overrun: 'Budget overrun: spending and commitments exceed the approved budget.',
};

export function healthLabel(health: string): string {
  return HEALTH_LABELS[health] ?? health.replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase());
}

export function healthTone(health: string): 'green' | 'orange' | 'red' | 'gray' {
  if (health === 'at_risk') return 'orange';
  if (health === 'archived' || health === 'planning') return 'gray';
  if (health === 'accepted' || health === 'complete' || health === 'ready_to_launch' || health === 'on_track') return 'green';
  return 'gray';
}

export function reasonTab(reason: string): 'work' | 'controls' | 'sprints' | 'handover' {
  if (reason === 'overdue_task' || reason === 'blocked_task' || reason === 'due_after_publish') return 'work';
  return 'controls';
}

export function reasonLabel(reason: string): string {
  return HEALTH_REASONS[reason] ?? reason.replace(/_/g, ' ');
}

export function severityTone(severity: string): 'red' | 'orange' | 'blue' | 'gray' {
  if (severity === 'high') return 'red';
  if (severity === 'medium') return 'orange';
  if (severity === 'low') return 'blue';
  return 'gray';
}
