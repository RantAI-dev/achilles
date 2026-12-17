import React, { useEffect, useMemo, useState } from 'react';
import NumberFlow from '@number-flow/react';
import {
  Check,
  CheckCircle2,
  Clock,
  Database,
  MessageSquare,
  Plus,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react';
import { useConversations } from '../chat/state/useChat';
import { useAchilles } from '../../store/AchillesContext';
import { resolveApprovalRoute } from '../../data/dataSource';
import {
  canDecideApproval,
  canViewApproval,
  isApprovalPendingForUser,
} from '../../lib/permissions';
import { isRefused } from '../../api/errors';
import { useWorkspaceAsset } from '../../api/queries/useWorkspaceAssets';
import { useRecentWorkspaceAssets } from '../../api/queries/useRecentWorkspaceAssets';
import type { ApprovalRequest } from '../../types/achilles';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../components/ui/dialog';
import { Select, type SelectOption } from '../../components/ui/select';

const CATEGORY_OPTIONS: SelectOption<ApprovalRequest['category']>[] = [
  { value: 'Expense', label: 'Expense' },
  { value: 'Equipment', label: 'Equipment' },
  { value: 'Travel', label: 'Travel' },
  { value: 'Vendor', label: 'Vendor' },
  { value: 'Leave', label: 'Leave' },
];

export const ApprovalsModule: React.FC = () => {
  const {
    currentUser,
    users,
    approvals,
    approvalsFilter,
    selectedApprovalId,
    setSelectedApprovalId,
    createApprovalModalOpen,
    setCreateApprovalModalOpen,
    decideApproval,
    createApprovalRequest,
    getUserById,
    navigateToEntity,
    openWorkspaceAsset,
    assets,
    spaces,
    teams,
  } = useAchilles();
  const { data: conversations = [] } = useConversations();

  const [note, setNote] = useState('');
  const [reqTitle, setReqTitle] = useState('');
  const [reqCategory, setReqCategory] = useState<ApprovalRequest['category']>('Expense');
  const [reqAmount, setReqAmount] = useState('');
  const [reqSummary, setReqSummary] = useState('');

  useEffect(() => {
    if (createApprovalModalOpen) {
      setReqTitle('');
      setReqCategory('Expense');
      setReqAmount('');
      setReqSummary('');
    }
  }, [createApprovalModalOpen]);

  const viewableApprovals = useMemo(
    () => approvals.filter((a) => canViewApproval(currentUser, a)),
    [approvals, currentUser]
  );

  const filtered = useMemo(() => {
    if (approvalsFilter === 'all') return viewableApprovals;
    if (approvalsFilter === 'pending') {
      return viewableApprovals.filter((a) => isApprovalPendingForUser(currentUser, a));
    }
    return viewableApprovals.filter((a) => a.status === approvalsFilter);
  }, [viewableApprovals, approvalsFilter, currentUser]);

  const active = filtered.find((a) => a.id === selectedApprovalId) ?? filtered[0] ?? null;

  const canActOnActive = active ? canDecideApproval(currentUser, active) : false;
  const activeCurrentStep = active?.chain.find((s) => s.state === 'current');

  const canViewActiveChat = Boolean(
    active?.chatChannelId && conversations.some((c) => c.id === active.chatChannelId)
  );
  // The archive Base comes from the server: the approval's Base by id, else the first listed.
  const archiveQuery = useWorkspaceAsset(active?.archiveBaseId ?? null, {
    enabled: Boolean(active?.archiveBaseId),
  });
  const firstBaseQuery = useRecentWorkspaceAssets({ kind: ['base'] }, {
    enabled: Boolean(active) && !active?.archiveBaseId,
  });
  const archiveBaseAsset = active?.archiveBaseId
    ? archiveQuery.data && !isRefused(archiveQuery.error) ? archiveQuery.data : undefined
    : firstBaseQuery.assets[0];
  const canViewArchiveBase = Boolean(archiveBaseAsset);

  const previewChain = useMemo(() => {
    const route = resolveApprovalRoute({
      requester: currentUser,
      category: reqCategory,
      users,
      teams,
      assets,
      spaces,
    });
    return route.chain.map((step, idx) => ({
      user: getUserById(step.approverId),
      roleLabel: step.roleLabel,
      stateLabel:
        idx === 0
          ? 'Submits'
          : idx === 1
            ? '1st Approver'
            : idx === 2
              ? '2nd Approver'
              : `Step ${idx}`,
    }));
  }, [currentUser, reqCategory, users, teams, assets, spaces, getUserById]);

  const handleOpenCreate = () => {
    setCreateApprovalModalOpen(true);
  };

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!reqTitle.trim()) return;
    const created = createApprovalRequest({
      title: reqTitle.trim(),
      category: reqCategory,
      amount: reqAmount.trim() || undefined,
      summary: reqSummary.trim() || reqTitle.trim(),
    });
    if (created) {
      setCreateApprovalModalOpen(false);
    }
  };

  const filterHeading =
    approvalsFilter === 'all'
      ? 'All Requests'
      : approvalsFilter === 'pending'
        ? 'Pending My Approval'
        : approvalsFilter === 'approved'
          ? 'Approved Requests'
          : 'Rejected Requests';

  return (
    <div className="h-full flex flex-col bg-muted/25 overflow-hidden">
      {/* Flush h-14 Top Header */}
      <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-4 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <CheckCircle2 className="h-5 w-5 text-primary shrink-0" />
          <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
            {filterHeading}
          </h1>
          <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 font-mono text-xs tabular-nums text-muted-foreground shrink-0">
            <NumberFlow value={filtered.length} />
          </span>
        </div>

        {currentUser.orgRole !== 'guest' && (
          <Button
            variant="default"
            size="md"
            onClick={handleOpenCreate}
            className="shrink-0"
          >
            <Plus className="h-4 w-4" />
            <span>New Request</span>
          </Button>
        )}
      </header>

      {/* 2-Pane Split */}
      <div className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden">
        {/* Left List */}
        <div className="w-full lg:w-[340px] shrink-0 border-b lg:border-b-0 lg:border-r border-border bg-card flex flex-col max-h-[38vh] lg:max-h-none">
          <div className="flex-1 overflow-y-auto pb-4 divide-y divide-border">
            {filtered.length === 0 ? (
              <div className="p-6 text-center text-sm text-muted-foreground">
                {approvalsFilter === 'pending'
                  ? `No requests waiting for ${currentUser.name.split(' ')[0]}'s approval.`
                  : 'No requests in this queue.'}
              </div>
            ) : (
              filtered.map((a) => {
                const req = getUserById(a.requesterId);
                const isSelected = active?.id === a.id;
                const currentStep = a.status === 'pending' ? a.chain.find((s) => s.state === 'current') : undefined;
                const currentApprover = currentStep ? getUserById(currentStep.approverId) : undefined;
                return (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => setSelectedApprovalId(a.id)}
                    className={`w-full px-4 py-3.5 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.99] cursor-pointer ${
                      isSelected
                        ? 'bg-primary/[0.07] border-l-2 border-l-primary'
                        : 'hover:bg-muted/40'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="text-xs font-mono font-semibold tabular-nums text-muted-foreground">
                        {a.code}
                      </span>
                      <span
                        className={`rounded-md border px-2 py-0.5 text-xs font-medium uppercase tracking-wide ${
                          a.status === 'pending'
                            ? 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                            : a.status === 'approved'
                              ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                              : 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                        }`}
                      >
                        {a.status}
                      </span>
                    </div>
                    <p className="text-sm font-medium text-foreground line-clamp-2">{a.title}</p>
                    <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
                      <span className="truncate">{req.name} · {a.submittedAt}</span>
                      {currentApprover && (
                        <span className="text-primary font-medium truncate shrink-0">
                          Awaiting {currentApprover.name}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Right Detail & Approval Chain */}
        {!active ? (
          <div className="flex-1 flex items-center justify-center p-8">
            <div className="max-w-sm text-center space-y-3">
              <div className="mx-auto h-11 w-11 rounded-xl border border-border bg-card flex items-center justify-center text-muted-foreground shadow-2xs">
                <CheckCircle2 className="h-5 w-5" />
              </div>
              <div className="space-y-1">
                <h2 className="text-base font-semibold text-foreground">No approvals to review</h2>
                <p className="text-sm text-muted-foreground">
                  {currentUser.orgRole === 'guest'
                    ? 'External guest accounts do not have access to internal approval workflows.'
                    : 'Requests awaiting your review or submitted by you will appear here.'}
                </p>
              </div>
              {currentUser.orgRole !== 'guest' && (
                <Button size="sm" variant="outline" onClick={handleOpenCreate}>
                  <Plus className="h-3.5 w-3.5" />
                  New Request
                </Button>
              )}
            </div>
          </div>
        ) : (
          <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
            <div className="h-12 px-6 border-b border-border bg-card/80 flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="font-mono text-xs font-semibold tabular-nums text-muted-foreground shrink-0">
                  {active.code}
                </span>
                <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-muted-foreground shrink-0">
                  {active.category}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {active.status === 'pending' && activeCurrentStep && (
                  <span className="hidden sm:inline-flex items-center gap-1.5 rounded-md border border-primary/25 bg-primary/[0.08] px-2.5 py-0.5 text-xs font-medium text-primary">
                    <Clock className="h-3 w-3" />
                    Awaiting {getUserById(activeCurrentStep.approverId).name}
                  </span>
                )}
                <span
                  className={`rounded-md border px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wide shrink-0 ${
                    active.status === 'pending'
                      ? 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                      : active.status === 'approved'
                        ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                        : 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                  }`}
                >
                  {active.status}
                </span>
              </div>
            </div>

          <div className="flex-1 overflow-y-auto p-6 pb-8">
            <div className="max-w-3xl mx-auto space-y-5">
              <div className="rounded-lg border border-border bg-card p-6 shadow-2xs space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-semibold tracking-[-0.02em] text-foreground">{active.title}</h2>
                  </div>
                  {active.amount && (
                    <div className="rounded-lg border border-primary/25 bg-primary/[0.06] px-3.5 py-2 text-right">
                      <p className="text-xs uppercase tracking-wider text-primary font-semibold">
                        Budget / Scope
                      </p>
                      <p className="text-base font-mono font-bold tabular-nums text-foreground">{active.amount}</p>
                    </div>
                  )}
                </div>

                <p className="text-sm text-muted-foreground leading-relaxed">{active.summary}</p>

                {/* Cross-module Links */}
                {(canViewActiveChat || canViewArchiveBase) && (
                  <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-border">
                    {canViewActiveChat && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => navigateToEntity('chat', active.chatChannelId)}
                      >
                        <MessageSquare className="h-3.5 w-3.5 text-primary" />
                        View Synced Chat Card
                      </Button>
                    )}
                    {canViewArchiveBase && archiveBaseAsset && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => openWorkspaceAsset(archiveBaseAsset.id)}
                      >
                        <Database className="h-3.5 w-3.5 text-primary" />
                        Open Base Archive Record
                      </Button>
                    )}
                  </div>
                )}
              </div>

              {/* Visual Approval Chain */}
              <div className="rounded-lg border border-border bg-card p-6 shadow-2xs">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-4">
                  Approval Chain (Auto-Routed via Team Directory)
                </h3>
                <div className="space-y-3">
                  {active.chain.map((step, i) => {
                    const approver = getUserById(step.approverId);
                    const isMyTurn = step.state === 'current' && step.approverId === currentUser.id;
                    return (
                      <div key={i} className="flex items-start gap-3">
                        <div className="flex flex-col items-center">
                          <div
                            className={`h-7 w-7 rounded-full flex items-center justify-center border ${
                              step.state === 'approved'
                                ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                                : step.state === 'rejected'
                                  ? 'border-rose-500/35 bg-rose-500/10 text-rose-600 dark:text-rose-400'
                                  : step.state === 'current'
                                    ? 'border-primary bg-primary/10 text-primary'
                                    : 'border-border bg-muted/40 text-muted-foreground'
                            }`}
                          >
                            {step.state === 'approved' ? (
                              <CheckCircle2 className="h-4 w-4" />
                            ) : step.state === 'rejected' ? (
                              <XCircle className="h-4 w-4" />
                            ) : (
                              <Clock className="h-3.5 w-3.5" />
                            )}
                          </div>
                          {i < active.chain.length - 1 && (
                            <div className="w-px h-6 bg-border my-1" />
                          )}
                        </div>

                        <div
                          className={`flex-1 flex items-center justify-between gap-3 rounded-lg border px-4 py-3 ${
                            step.state === 'current'
                              ? 'border-primary/30 bg-primary/[0.04]'
                              : 'border-border bg-muted/25'
                          }`}
                        >
                          <div className="flex items-center gap-3">
                            <UserAvatar user={approver} size="sm" showPresence />
                            <div>
                              <p className="text-sm font-semibold text-foreground">{approver.name}</p>
                              <p className="text-xs text-muted-foreground">{step.roleLabel}</p>
                            </div>
                          </div>
                          <div className="text-right">
                            <span
                              className={`text-xs font-semibold uppercase tracking-wide ${
                                step.state === 'current' ? 'text-primary' : 'text-muted-foreground'
                              }`}
                            >
                              {isMyTurn
                                ? 'Your Turn'
                                : step.state === 'current'
                                  ? 'Pending Review'
                                  : step.state}
                            </span>
                            {step.timestamp && (
                              <p className="text-xs font-mono tabular-nums text-muted-foreground mt-0.5">
                                {step.timestamp}
                              </p>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Action Controls */}
                {active.status === 'pending' ? (
                  canActOnActive ? (
                    <div className="mt-5 pt-4 border-t border-border space-y-3">
                      <input
                        type="text"
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                        placeholder="Optional decision note (will sync to Chat card & Base archive)..."
                        className="w-full h-9 rounded-md border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                      />
                      <div className="flex items-center justify-end gap-2">
                        <Button
                          variant="outline"
                          size="md"
                          onClick={() => {
                            decideApproval(active.id, 'rejected', note || undefined);
                            setNote('');
                          }}
                          className="hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400"
                        >
                          <X className="h-4 w-4" /> Reject
                        </Button>
                        <Button
                          variant="default"
                          size="md"
                          onClick={() => {
                            decideApproval(active.id, 'approved', note || undefined);
                            setNote('');
                          }}
                        >
                          <Check className="h-4 w-4" /> Approve &amp; Sync
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-5 pt-4 border-t border-border flex items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span>
                        Waiting for{' '}
                        <strong className="text-foreground">
                          {activeCurrentStep
                            ? getUserById(activeCurrentStep.approverId).name
                            : 'current approver'}
                        </strong>
                        {activeCurrentStep ? ` (${activeCurrentStep.roleLabel})` : ''} to review.
                      </span>
                      <span className="rounded-md border border-border bg-muted/40 px-2 py-0.5 font-medium">
                        Read-only
                      </span>
                    </div>
                  )
                ) : (
                  active.decisionNote && (
                    <div className="mt-4 rounded-md bg-muted/40 border border-border px-4 py-3 text-sm text-muted-foreground">
                      <strong className="text-foreground">Decision Note:</strong> {active.decisionNote}
                    </div>
                  )
                )}
              </div>
            </div>
          </div>
          </div>
        )}
      </div>

      {/* New Request Dialog */}
      <Dialog
        open={createApprovalModalOpen && currentUser.orgRole !== 'guest'}
        onOpenChange={setCreateApprovalModalOpen}
      >
        <DialogContent
          className="max-w-lg p-0 overflow-hidden flex flex-col max-h-[82vh]"
          showCloseButton={false}
        >
          <form onSubmit={handleCreateSubmit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
            <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3 shrink-0">
              <div className="flex items-start gap-3 min-w-0">
                <div className="h-9 w-9 rounded-lg border border-primary/25 bg-primary/10 text-primary flex items-center justify-center shrink-0">
                  <ShieldCheck className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <DialogTitle>New Request</DialogTitle>
                  <DialogDescription className="mt-0.5">
                    Auto-routed via your team directory and synced to Chat &amp; Base.
                  </DialogDescription>
                </div>
              </div>
              <DialogClose />
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              <div className="space-y-1.5">
                <label htmlFor="apr-title" className="block text-xs font-medium text-foreground">
                  Request Title
                </label>
                <input
                  id="apr-title"
                  type="text"
                  autoFocus
                  required
                  value={reqTitle}
                  onChange={(e) => setReqTitle(e.target.value)}
                  placeholder="e.g., Q4 Cloud Observability Expansion"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <span className="block text-xs font-medium text-foreground">Category</span>
                  <Select
                    value={reqCategory}
                    onValueChange={setReqCategory}
                    options={CATEGORY_OPTIONS}
                    aria-label="Approval category"
                    className="w-full"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="apr-amount" className="block text-xs font-medium text-foreground">
                    Amount / Scope <span className="text-muted-foreground font-normal">(optional)</span>
                  </label>
                  <input
                    id="apr-amount"
                    type="text"
                    value={reqAmount}
                    onChange={(e) => setReqAmount(e.target.value)}
                    placeholder="e.g., $4,500"
                    className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="apr-summary" className="block text-xs font-medium text-foreground">
                  Business Justification
                </label>
                <textarea
                  id="apr-summary"
                  rows={3}
                  required
                  value={reqSummary}
                  onChange={(e) => setReqSummary(e.target.value)}
                  placeholder="Describe the vendor, timeline, or operational impact..."
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 resize-none"
                />
              </div>

              {/* Live Approver Chain Preview */}
              <div className="rounded-lg border border-border bg-muted/25 p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Approver Chain Preview
                  </span>
                  <span className="text-[11px] font-mono text-muted-foreground tabular-nums">
                    {previewChain.length} steps
                  </span>
                </div>
                <div className="space-y-2">
                  {previewChain.map((step, idx) => (
                    <div key={`${step.user.id}-${idx}`} className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        <UserAvatar user={step.user} size="xs" />
                        <span className="font-medium text-foreground truncate">{step.user.name}</span>
                        <span className="text-muted-foreground truncate">· {step.roleLabel}</span>
                      </div>
                      <span className="rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground shrink-0">
                        {step.stateLabel}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setCreateApprovalModalOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={!reqTitle.trim() || !reqSummary.trim()}>
                <Check className="h-3.5 w-3.5" />
                Submit Request
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
};
