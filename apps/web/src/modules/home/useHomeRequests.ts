import { useMemo } from 'react';
import { useAccess } from '../../api/AccessProvider';
import { isApiError } from '../../api/errors';
import type { WorkRequest } from '../../api/clients/work/delivery';
import { useAchilles } from '../../store/AchillesContext';
import type { ApprovalRequest } from '../../types/achilles';
import { useRequests } from '../approvals/useRequests';
import { useRequestList } from '../approvals/serverRequests/data';
import { useServerNavigation } from '../tasks/serverWork/navigation';

export type HomeRequestStatus = 'ready' | 'loading' | 'error' | 'denied';

export interface HomeRequestItem {
  id: string;
  title: string;
  code: string;
  serviceId: string;
}

export interface HomeRequestsView {
  mode: 'demo' | 'api';
  status: HomeRequestStatus;
  /** Pending demo approvals the viewer may decide, including legacy standalone approvals. */
  approvals: ApprovalRequest[];
  /** The authoritative API inbox when Requests is on the server door. */
  apiRequests: HomeRequestItem[];
  count: number;
  error: unknown;
  nextPageError: unknown;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  decideRequest: (id: string, decision: 'approved' | 'rejected') => void;
  openRequest: (id?: string) => void;
  openAllRequests: () => void;
  retryRequests: () => void;
  fetchNextPageRequests: () => void;
}

function refused(error: unknown): boolean {
  return isApiError(error) && [401, 403, 404].includes(error.status);
}

function toRequestItem(request: WorkRequest): HomeRequestItem {
  return {
    id: request.id,
    title: request.title,
    code: request.requestNumber,
    serviceId: request.serviceId,
  };
}

export function useHomeRequests(): HomeRequestsView {
  const app = useAchilles();
  const access = useAccess();
  const route = access.route('approvals');
  const nav = useServerNavigation();
  const req = useRequests();

  const apiEnabled =
    route === 'api' && access.canAccess('approvals') && app.currentUser.orgRole !== 'guest';
  const list = useRequestList(nav.scope, { queue: 'inbox' }, apiEnabled);

  const approvals = useMemo(() => {
    const seen = new Set<string>();
    const rows: ApprovalRequest[] = [];
    for (const view of req.views) {
      if (view.kind !== 'approval' || !view.approval || !view.canDecide) continue;
      if (seen.has(view.id)) continue;
      seen.add(view.id);
      rows.push(view.approval);
    }
    return rows;
  }, [req.views]);

  let status: HomeRequestStatus = 'ready';
  if (route === 'api') {
    if (!apiEnabled) status = 'denied';
    else if (list.isLoading) status = 'loading';
    else if (list.isError) status = refused(list.error) ? 'denied' : 'error';
    else if (list.isFetchingNextPage) status = 'ready';
  }

  const apiRequests = useMemo(() => {
    if (route !== 'api' || status !== 'ready') return [];
    return list.requests.map(toRequestItem);
  }, [route, status, list.requests]);

  const decideRequest = (id: string, decision: 'approved' | 'rejected') => {
    if (route === 'api') return;
    if (route === 'demo') {
      if (!req.enabled) return;
      const result = req.ops.decideApproval(
        id,
        decision === 'approved' ? 'approve' : 'reject',
      );
      if (!result.ok && result.error) {
        app.showToast('Decision not saved', result.error, 'info');
      }
      return;
    }
    // Hidden route keeps the legacy demo-door Home behavior expected by existing tests.
    app.decideApproval(id, decision);
  };

  const openRequest = (id?: string) => {
    if (route === 'api') {
      nav.open({ kind: 'requests' });
      return;
    }
    if (id) app.navigateToEntity('approvals', id);
    else app.setActiveModule('approvals');
  };

  const openAllRequests = () => {
    if (route === 'api') nav.open({ kind: 'requests' });
    else app.setActiveModule('approvals');
  };

  return {
    mode: route === 'api' ? 'api' : 'demo',
    status: route === 'api' ? status : 'ready',
    approvals: route === 'api' ? [] : approvals,
    apiRequests,
    count: route === 'api' ? apiRequests.length : approvals.length,
    error: route === 'api' ? list.error : null,
    nextPageError: route === 'api' ? list.nextPageError : null,
    hasNextPage: route === 'api' && status === 'ready' && Boolean(list.hasNextPage),
    isFetchingNextPage: list.isFetchingNextPage,
    decideRequest,
    openRequest,
    openAllRequests,
    retryRequests: () => {
      if (route === 'api') list.refetch();
    },
    fetchNextPageRequests: () => {
      if (route === 'api' && list.hasNextPage) list.fetchNextPage();
    },
  };
}
