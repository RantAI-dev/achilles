import { useAccess } from '../../api/AccessProvider';
import { ServerRequests } from './serverRequests';
import { useServerNavigation } from '../tasks/serverWork/navigation';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Inbox, Plus } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { cn } from '../../lib/cn';
import type { ApprovalsFilter } from '../../store/types';
import { Button } from '../../components/ui/button';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { Select } from '../../components/ui/select';
import type {
  RequestQueueSection,
  RequestView,
} from './requestsTypes';
import { useRequests } from './useRequests';
import { RequestList } from './RequestQueue';
import { RequestDetail } from './RequestDetail';
import { TeamQueue } from './TeamQueue';
import { CatalogView } from './CatalogView';

type RequestTab = 'inbox' | 'team' | 'approvals' | 'submitted' | 'catalog';

const TABS: Array<{ id: RequestTab; label: string }> = [
  { id: 'inbox', label: 'Inbox' },
  { id: 'team', label: 'Team inbox' },
  { id: 'approvals', label: 'Approvals' },
  { id: 'submitted', label: 'Submitted' },
  { id: 'catalog', label: 'Catalog' },
];

const APPROVAL_FILTERS: Array<{ value: ApprovalsFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'pending', label: 'Pending' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
];

export const ApprovalsModule: React.FC = () => {
  const access = useAccess();
  const { open } = useServerNavigation();
  if (access.route("approvals") === "api") return <ServerRequests open={open} />;
  if (!access.canAccess("approvals")) return null;
  return <LocalRequests />;
};

const LocalRequests: React.FC = () => {
  const req = useRequests();
  const {
    selectedApprovalId,
    setSelectedApprovalId,
    approvalsFilter,
    setApprovalsFilter,
  } = useAchilles();
  const [tab, setTab] = useState<RequestTab>(() =>
    selectedApprovalId &&
    !req.inboxItems.some((view) => view.id === selectedApprovalId)
      ? 'approvals'
      : 'inbox'
  );
  const [selectedId, setSelectedId] = useState<string | null>(
    selectedApprovalId || null
  );
  const [teamFilter, setTeamFilter] = useState<string>('all');
  const lastApprovalRef = useRef(selectedApprovalId);

  useEffect(() => {
    if (
      selectedApprovalId &&
      selectedApprovalId !== lastApprovalRef.current
    ) {
      lastApprovalRef.current = selectedApprovalId;
      const target = req.views.find((view) => view.id === selectedApprovalId);
      if (target) {
        setSelectedId(selectedApprovalId);
        if (
          tab === 'catalog' ||
          tab === 'submitted' ||
          tab === 'team' ||
          (tab === 'inbox' &&
            !req.inboxItems.some((view) => view.id === selectedApprovalId))
        ) {
          setTab('approvals');
        }
      }
    }
  }, [selectedApprovalId, req.views, req.inboxItems, tab]);

  const changeTab = (next: RequestTab) => {
    if (next === tab) return;
    setTab(next);
    setSelectedId(null);
  };

  const selectRequest = (id: string) => {
    setSelectedId(id);
    const approval = req.approvals.find((item) => item.id === id);
    if (approval) {
      lastApprovalRef.current = id;
      setSelectedApprovalId(id);
    }
  };

  const handleSubmitted = (id: string) => {
    setTab('submitted');
    setSelectedId(id);
    const approval = req.approvals.find((item) => item.id === id);
    if (approval) {
      lastApprovalRef.current = id;
      setSelectedApprovalId(id);
    }
  };

  const submittedSections = useMemo<RequestQueueSection[]>(
    () => [
      { id: 'submitted', title: 'Submitted by me', items: req.submittedList },
    ],
    [req.submittedList]
  );

  const approvalSections = useMemo<RequestQueueSection[]>(
    () => [{ id: 'approvals', title: 'Approvals', items: req.approvalsList }],
    [req.approvalsList]
  );

  const splitView = (
    sections: RequestQueueSection[],
    items: RequestView[],
    mode: 'review' | 'submitted',
    empty: React.ReactNode,
    ariaLabel: string
  ) => {
    const selectedInList = Boolean(
      selectedId && items.some((item) => item.id === selectedId)
    );
    const active =
      (selectedInList
        ? items.find((item) => item.id === selectedId)
        : undefined) ??
      items[0] ??
      null;
    return (
      <div className="flex h-full min-h-0 flex-col lg:flex-row">
        <div
          className={cn(
            'w-full border-b border-border bg-card lg:w-[360px] lg:shrink-0 lg:overflow-y-auto lg:border-b-0 lg:border-r',
            selectedInList && 'hidden lg:block'
          )}
        >
          <RequestList
            sections={sections}
            selectedId={active?.id ?? null}
            onSelect={selectRequest}
            empty={empty}
            ariaLabel={ariaLabel}
          />
        </div>
        {active && (
          <div
            className={cn(
              'min-w-0 flex-1 overflow-y-auto',
              selectedInList ? 'block' : 'hidden lg:block'
            )}
          >
            <RequestDetail
              request={active}
              mode={mode}
              onBack={() => setSelectedId(null)}
            />
          </div>
        )}
      </div>
    );
  };

  const header = (
    <header className="shrink-0 border-b border-border bg-background px-4 pt-4 sm:px-6">
      <div className={cn('flex flex-wrap items-start justify-between gap-3', !req.enabled && 'pb-4')}>
        <div className="flex min-w-0 items-start gap-3">
          <span
            className="cal-tone-blue inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--ce-bg)] text-[var(--ce-text)]"
            aria-hidden="true"
          >
            <Inbox className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground">
              Requests
            </h1>
            <p className="mt-0.5 max-w-xl text-[13px] leading-snug text-fg-3">
              Work requests and approvals from every project.
            </p>
          </div>
        </div>
        {req.enabled && (
          <Button
            size="sm"
            onClick={() => changeTab('catalog')}
            className="shrink-0"
          >
            <Plus className="h-4 w-4" />
            New request
          </Button>
        )}
      </div>
      {req.enabled && (
        <div
          role="tablist"
          aria-label="Requests views"
          className="mt-3 flex gap-5 overflow-x-auto"
        >
          {TABS.map((item) => (
            <button
              key={item.id}
              id={`requests-tab-${item.id}`}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              aria-controls="requests-panel"
              onClick={() => changeTab(item.id)}
              className={cn(
                'shrink-0 whitespace-nowrap border-b-2 pb-2.5 text-[13px] transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                tab === item.id
                  ? 'border-foreground font-medium text-foreground'
                  : 'border-transparent text-fg-2 hover:text-foreground'
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </header>
  );

  if (!req.canAccessApprovals) {
    return (
      <div className="flex h-full flex-col bg-background">
        {header}
        <div className="flex flex-1 items-center justify-center p-8 text-center text-sm text-fg-3">
          Requests aren’t available in this workspace.
        </div>
      </div>
    );
  }

  if (req.currentUser.orgRole === 'guest') {
    return (
      <div className="flex h-full flex-col bg-background">
        {header}
        <div className="flex flex-1 items-center justify-center p-8">
          <p className="max-w-sm text-center text-sm text-fg-3">
            External guest accounts do not have access to internal request workflows.
          </p>
        </div>
      </div>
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
        {tab === 'inbox' &&
          splitView(
            req.inboxSections,
            req.inboxItems,
            'review',
            'No requests waiting for your review.',
            'Inbox'
          )}

        {tab === 'team' &&
          (req.teamOptions.length === 0 ? (
            <div className="flex h-full items-center justify-center px-6 py-10 text-center text-[13px] text-fg-3">
              You don’t review any team intake queues.
            </div>
          ) : (
            <div className="flex h-full min-h-0 flex-col">
              <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2.5 sm:px-6">
                <label
                  htmlFor="team-queue-filter"
                  className="text-xs font-medium text-fg-3"
                >
                  Team queue
                </label>
                <Select
                  id="team-queue-filter"
                  value={teamFilter}
                  onValueChange={setTeamFilter}
                  options={[
                    { value: 'all', label: 'All teams' },
                    ...req.teamOptions.map((team) => ({
                      value: team.id,
                      label: team.name,
                    })),
                  ]}
                  aria-label="Team queue"
                  size="sm"
                  className="w-52 max-w-full"
                />
                <span className="text-xs tabular-nums text-fg-3">
                  {req.teamQueue(teamFilter).length} pending
                </span>
              </div>
              <div className="min-h-0 flex-1">
                <TeamQueue teamId={teamFilter} />
              </div>
            </div>
          ))}

        {tab === 'approvals' && (
          <div className="flex h-full min-h-0 flex-col">
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2.5 sm:px-6">
              <SegmentedControl<ApprovalsFilter>
                size="sm"
                value={approvalsFilter}
                onValueChange={setApprovalsFilter}
                ariaLabel="Approval status filter"
                options={APPROVAL_FILTERS}
              />
              <span className="text-xs tabular-nums text-fg-3">
                {req.approvalsList.length}{' '}
                {req.approvalsList.length === 1 ? 'request' : 'requests'}
              </span>
            </div>
            <div className="min-h-0 flex-1">
              {splitView(
                approvalSections,
                req.approvalsList,
                'review',
                'No requests in this approval view.',
                'Approvals'
              )}
            </div>
          </div>
        )}

        {tab === 'submitted' &&
          splitView(
            submittedSections,
            req.submittedList,
            'submitted',
            <span className="inline-flex flex-col items-center gap-2">
              No submissions yet.
              <Button variant="outline" size="sm" onClick={() => changeTab('catalog')}>
                <Plus className="h-3.5 w-3.5" />
                New request
              </Button>
            </span>,
            'Submitted by me'
          )}

        {tab === 'catalog' && <CatalogView onSubmitted={handleSubmitted} />}
      </main>
    </div>
  );
};
