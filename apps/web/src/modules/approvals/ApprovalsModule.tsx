import React, { useMemo, useState } from 'react';
import NumberFlow from '@number-flow/react';
import {
  Check,
  CheckCircle2,
  Clock,
  Database,
  MessageSquare,
  X,
  XCircle,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import {
  canDecideApproval,
  canViewApproval,
  canViewAsset,
  canViewChannel,
  isApprovalPendingForUser,
} from '../../lib/permissions';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { Button } from '../../components/ui/button';

export const ApprovalsModule: React.FC = () => {
  const {
    currentUser,
    approvals,
    approvalsFilter,
    selectedApprovalId,
    setSelectedApprovalId,
    decideApproval,
    getUserById,
    navigateToEntity,
    openWorkspaceAsset,
    assets,
    channels,
    spaces,
    teams,
  } = useAchilles();

  const [note, setNote] = useState('');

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

  const active =
    filtered.find((a) => a.id === selectedApprovalId) ??
    viewableApprovals.find((a) => a.id === selectedApprovalId) ??
    filtered[0] ??
    viewableApprovals[0];

  const canActOnActive = active ? canDecideApproval(currentUser, active) : false;
  const activeCurrentStep = active?.chain.find((s) => s.state === 'current');

  const activeChatChannel = active?.chatChannelId
    ? channels.find((c) => c.id === active.chatChannelId)
    : undefined;
  const canViewActiveChat = activeChatChannel
    ? canViewChannel(currentUser, activeChatChannel)
    : false;
  const archiveBaseAsset = assets.find((a) => a.id === 'asset-base-1');
  const canViewArchiveBase = archiveBaseAsset
    ? canViewAsset(currentUser, archiveBaseAsset, spaces, teams)
    : false;

  return (
    <div className="h-full flex flex-col lg:flex-row bg-muted/25 overflow-hidden">
      {/* Left List */}
      <div className="w-full lg:w-[340px] shrink-0 border-b lg:border-b-0 lg:border-r border-border bg-card flex flex-col max-h-[38vh] lg:max-h-none">
        <div className="h-14 px-6 border-b border-border flex items-center justify-between shrink-0">
          <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground capitalize">
            {approvalsFilter === 'all'
              ? 'All Approvals'
              : approvalsFilter === 'pending'
                ? 'Pending My Approval'
                : `${approvalsFilter} Approvals`}
          </h1>
          <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 font-mono text-xs tabular-nums text-muted-foreground">
            <NumberFlow value={filtered.length} />
          </span>
        </div>
        <div className="flex-1 overflow-y-auto pb-20 divide-y divide-border">
          {filtered.length === 0 ? (
            <div className="p-6 text-center text-sm text-muted-foreground">
              {approvalsFilter === 'pending'
                ? `No requests waiting for ${currentUser.name.split(' ')[0]}’s approval.`
                : 'No requests in this queue.'}
            </div>
          ) : (
            filtered.map((a) => {
              const req = getUserById(a.requesterId);
              const isSelected = active?.id === a.id;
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
                  <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                    {req.name} · {a.submittedAt}
                  </p>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Right Detail & Approval Chain */}
      {active && (
        <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
          <div className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="font-mono text-xs font-semibold tabular-nums text-muted-foreground shrink-0">
                {active.code}
              </span>
              <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-muted-foreground shrink-0">
                {active.category}
              </span>
            </div>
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

          <div className="flex-1 overflow-y-auto p-6 pb-24">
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
                    {canViewArchiveBase && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => openWorkspaceAsset('asset-base-1')}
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
  );
};
