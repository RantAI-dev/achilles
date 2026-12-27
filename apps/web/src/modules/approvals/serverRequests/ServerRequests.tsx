import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Inbox, Lock, Plus } from 'lucide-react';
import { useAccess } from '../../../api/AccessProvider';
import type { RequestListQueue } from '../../../api/clients/work/delivery';
import type { WorkRequest } from '../../../api/clients/work/delivery';
import { cn } from '../../../lib/cn';
import { Button } from '../../../components/ui/button';
import { LoadMoreFooter } from '../../../components/ui/LoadMoreFooter';
import { Select } from '../../../components/ui/select';
import type { ServerRequestsProps } from '../../tasks/serverWork/contract';
import { useServerNavigation } from '../../tasks/serverWork/navigation';
import {
  useRequestContexts,
  useRequestDirectory,
  useRequestList,
  useServerRequestActor,
} from './data';
import {
  canFulfillRequest,
  canTriageRequest,
} from './permissions';
import { LoadingRows } from './shared';
import { RequestList, ListFailure, type RequestQueueSection } from './RequestList';
import { RequestDetail } from './RequestDetail';
import { CatalogView } from './Catalog';
import { isRefusedRequestError } from './errors';

type RequestTab = 'inbox' | 'team' | 'approvals' | 'submitted' | 'catalog';

const TABS: ReadonlyArray<{ id: RequestTab; label: string }> = [
  { id: 'inbox', label: 'Inbox' },
  { id: 'team', label: 'Team inbox' },
  { id: 'approvals', label: 'Approvals' },
  { id: 'submitted', label: 'Submitted' },
  { id: 'catalog', label: 'Catalog' },
];

function UnavailableView({ message }: { message: string }) {
  return (
    <div className="flex h-full flex-col bg-background">
      <header className="shrink-0 border-b border-border bg-background px-4 pt-4 sm:px-6">
        <div className="flex min-w-0 items-start gap-3 pb-4">
          <span
            className="cal-tone-blue inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--ce-bg)] text-[var(--ce-text)]"
            aria-hidden="true"
          >
            <Inbox className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground">Requests</h1>
            <p className="mt-0.5 text-[13px] leading-snug text-fg-3">Work requests and approvals from every project.</p>
          </div>
        </div>
      </header>
      <div className="flex flex-1 items-center justify-center p-8 text-center">
        <p role="alert" className="flex max-w-sm items-start gap-2 text-sm text-fg-3">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          {message}
        </p>
      </div>
    </div>
  );
}

export const ServerRequests: React.FC<ServerRequestsProps> = ({ open, teamId }) => {
  const access = useAccess();
  const nav = useServerNavigation();
  const scope = nav.scope;
  const actor = useServerRequestActor();
  const teamScoped = Boolean(teamId);
  const canUse = access.canAccess('approvals') && !actor.isGuest;

  const [tab, setTab] = useState<RequestTab>('inbox');
  const [teamFilter, setTeamFilter] = useState('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [retained, setRetained] = useState<{ key: string; request: WorkRequest } | null>(null);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  useEffect(() => {
    setTab('inbox');
    setTeamFilter('all');
    setSelectedId(null);
    setRetained(null);
  }, [scope, teamId]);

  const includeProducts = !teamScoped && tab === 'catalog';
  const directory = useRequestDirectory(canUse);
  const contexts = useRequestContexts(scope, canUse, includeProducts);

  const queue: RequestListQueue | null = teamScoped
    ? 'team'
    : tab === 'catalog'
      ? null
      : tab;
  const listTeamId = teamScoped
    ? teamId
    : tab === 'team' && teamFilter !== 'all'
      ? teamFilter
      : undefined;
  const list = useRequestList(
    scope,
    { queue: queue ?? 'inbox', teamId: listTeamId },
    canUse && queue !== null,
  );
  const selectionKey = `${scope}|${teamId ?? ''}|${teamScoped ? 'team' : tab}|${listTeamId ?? ''}`;

  useEffect(() => {
    if (list.isError && isRefusedRequestError(list.error)) {
      setRetained(null);
      setSelectedId(null);
    }
  }, [list.isError, list.error]);

  const contextsData = useMemo(() => ({ projects: contexts.projects, teams: contexts.teams }), [contexts.projects, contexts.teams]);
  const isRefused = list.isError && isRefusedRequestError(list.error);

  const selectedFromList = selectedId ? list.requests.find((row) => row.id === selectedId) : undefined;
  const retainedRequest = retained?.key === selectionKey ? retained.request : null;
  const activeCandidate = selectedId && retainedRequest?.id === selectedId &&
    (!selectedFromList || retainedRequest.version >= selectedFromList.version)
    ? retainedRequest
    : selectedFromList ?? null;
  const active = isRefused ? null : activeCandidate;

  if (!access.canAccess('approvals')) {
    return <UnavailableView message="Requests aren’t available in this workspace." />;
  }
  if (actor.isGuest) {
    return <UnavailableView message="External guest accounts do not have access to request workflows." />;
  }

  const changeTab = (next: RequestTab) => {
    if (next === tab) return;
    setTab(next);
    setTeamFilter('all');
    setSelectedId(null);
    setRetained(null);
  };

  const changeTeamFilter = (next: string) => {
    setTeamFilter(next);
    setSelectedId(null);
    setRetained(null);
  };

  const selectRequest = (id: string) => {
    setSelectedId(id);
    setRetained((prev) => (prev && prev.key === selectionKey && prev.request.id === id ? prev : null));
  };

  const backToList = () => {
    setSelectedId(null);
    setRetained(null);
  };

  const handleUpdated = (updated: WorkRequest) => {
    setRetained({ key: selectionKey, request: updated });
    setSelectedId(updated.id);
  };

  const handleCreated = (created: WorkRequest) => {
    setTab('submitted');
    setTeamFilter('all');
    setRetained({ key: `${scope}|${teamId ?? ''}|submitted|`, request: created });
    setSelectedId(created.id);
  };

  const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % TABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = TABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const target = TABS[nextIndex];
    changeTab(target.id);
    tabRefs.current[target.id]?.focus();
  };

  const scopedTeam = teamId ? contexts.teams.find((team) => team.id === teamId) : undefined;
  const scopedTeamName = scopedTeam?.name ?? 'Team';

  const renderSplit = (
    sections: RequestQueueSection[],
    empty: React.ReactNode,
    ariaLabel: string,
  ) => {
    const detailOpen = Boolean(active);
    return (
      <div className="flex h-full min-h-0 flex-col lg:flex-row">
        <div
          className={cn(
            'w-full border-b border-border bg-card lg:shrink-0 lg:overflow-y-auto lg:border-b-0',
            // Alone, the list has the whole page; beside an open request it becomes a column.
            detailOpen && 'hidden lg:block lg:w-[360px] lg:border-r',
          )}
        >
          {list.isLoading ? (
            <LoadingRows />
          ) : list.isError ? (
            <ListFailure error={list.error} onRetry={list.refetch} busy={list.isFetching} />
          ) : (
            <>
              <RequestList
                sections={sections}
                selectedId={active?.id ?? null}
                onSelect={selectRequest}
                empty={empty}
                ariaLabel={ariaLabel}
                actor={actor}
                people={directory.byId}
                teams={contexts.teams}
                projects={contexts.projects}
              />
              {(list.hasNextPage || Boolean(list.nextPageError)) && (
                <div className="px-4 pb-5">
                  <LoadMoreFooter
                    hasNextPage={list.hasNextPage}
                    loadingMore={list.isFetchingNextPage}
                    error={list.nextPageError}
                    errorMessage="Couldn’t load more requests."
                    onLoadMore={list.fetchNextPage}
                  />
                </div>
              )}
            </>
          )}
        </div>
        {active && (
          <div className="min-w-0 flex-1 overflow-y-auto">
            <RequestDetail
              request={active}
              actor={actor}
              people={directory.byId}
              directory={directory}
              projects={contexts.projects}
              teams={contexts.teams}
              canTriage={canTriageRequest(actor, active, contextsData)}
              canFulfill={canFulfillRequest(actor, active, contextsData)}
              contextsFailed={contexts.failed}
              retryContexts={contexts.retry}
              onBack={backToList}
              onUpdated={handleUpdated}
              onOpenItem={(id) => open({ kind: 'item', id })}
            />
          </div>
        )}
      </div>
    );
  };

  if (teamScoped) {
    const scopedSections: RequestQueueSection[] = [{
      id: 'team-queue',
      title: `${scopedTeamName} intake`,
      items: list.requests,
    }];
    return (
      <section aria-label={`${scopedTeamName} team inbox`} className="flex h-full min-h-0 flex-col bg-background">
        <header className="shrink-0 border-b border-border bg-background px-4 py-3 md:px-6">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-[13px] font-semibold text-foreground">Team inbox</h2>
              <p className="mt-0.5 truncate text-xs text-fg-3">{scopedTeamName}</p>
            </div>
            <span className="shrink-0 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium tabular-nums text-fg-2">
              {list.isLoading ? '…' : list.isError ? '—' : list.requests.length}
            </span>
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-hidden">
          {renderSplit(scopedSections, 'No requests pending in this team queue.', `${scopedTeamName} intake`)}
        </div>
      </section>
    );
  }

  const header = (
    <header className="shrink-0 border-b border-border bg-background px-4 pt-4 sm:px-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span
            className="cal-tone-blue inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--ce-bg)] text-[var(--ce-text)]"
            aria-hidden="true"
          >
            <Inbox className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground">Requests</h1>
            <p className="mt-0.5 max-w-xl text-[13px] leading-snug text-fg-3">
              Work requests and approvals from every project.
            </p>
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          onClick={() => changeTab('catalog')}
          className="shrink-0 max-sm:min-h-11"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          New request
        </Button>
      </div>
      <div role="tablist" aria-label="Requests views" className="mt-3 flex gap-5 overflow-x-auto">
        {TABS.map((item, index) => (
          <button
            key={item.id}
            ref={(node) => { tabRefs.current[item.id] = node; }}
            id={`requests-tab-${item.id}`}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            aria-controls="requests-panel"
            tabIndex={tab === item.id ? 0 : -1}
            onClick={() => changeTab(item.id)}
            onKeyDown={(event) => onTabKeyDown(event, index)}
            className={cn(
              'min-h-9 shrink-0 whitespace-nowrap border-b-2 pb-2.5 text-[13px] transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-sm:min-h-11',
              tab === item.id
                ? 'border-foreground font-medium text-foreground'
                : 'border-transparent text-fg-2 hover:text-foreground',
            )}
          >
            {item.label}
          </button>
        ))}
      </div>
    </header>
  );

  let content: React.ReactNode;
  if (tab === 'catalog') {
    content = (
      <CatalogView
        actor={actor}
        directory={directory}
        contexts={contexts}
        onCreated={handleCreated}
      />
    );
  } else if (tab === 'inbox') {
    const triage = list.requests.filter((row) => row.serviceId === 'work_request');
    const approvals = list.requests.filter(
      (row) => row.serviceId !== 'work_request' && row.serviceId !== 'product_feedback',
    );
    content = renderSplit(
      [
        { id: 'needs-review', title: 'Needs review', items: triage },
        { id: 'approvals', title: 'Approvals', items: approvals },
      ].filter((section) => section.items.length > 0),
      'No requests waiting for your review.',
      'Inbox',
    );
  } else if (tab === 'team') {
    const teamOptions = [
      { value: 'all', label: 'All teams' },
      ...contexts.teams.map((team) => ({ value: team.id, label: team.name })),
    ];
    content = (
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2.5 sm:px-6">
          <label htmlFor="team-queue-filter" className="text-xs font-medium text-fg-3">Team queue</label>
          <Select
            id="team-queue-filter"
            value={teamFilter}
            onValueChange={changeTeamFilter}
            options={teamOptions}
            aria-label="Team queue"
            size="sm"
            className="w-52 max-w-full max-sm:min-h-11"
          />
          <span className="text-xs tabular-nums text-fg-3">
            {list.isLoading ? 'Loading…' : `${list.requests.length} pending`}
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          {renderSplit(
            [{ id: 'team-queue', title: teamFilter === 'all' ? 'Team intake' : `${contexts.teams.find((team) => team.id === teamFilter)?.name ?? 'Team'} intake`, items: list.requests }],
            'No requests pending in this queue.',
            'Team inbox',
          )}
        </div>
      </div>
    );
  } else if (tab === 'approvals') {
    const approvals = list.requests.filter((row) => row.serviceId !== 'product_feedback');
    content = renderSplit(
      [{ id: 'approvals', title: 'Approvals', items: approvals }],
      'No approval requests waiting for you.',
      'Approvals',
    );
  } else {
    content = renderSplit(
      [{ id: 'submitted', title: 'Submitted by me', items: list.requests }],
      'No submissions yet.',
      'Submitted by me',
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      {header}
      <main
        id="requests-panel"
        role="tabpanel"
        aria-labelledby={`requests-tab-${tab}`}
        className="min-h-0 flex-1 overflow-hidden"
      >
        {content}
      </main>
    </div>
  );
};
