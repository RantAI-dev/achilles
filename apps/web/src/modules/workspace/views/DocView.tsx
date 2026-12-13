import React, { useState } from 'react';
import {
  Check,
  CheckCircle2,
  Database,
  ExternalLink,
  GitPullRequest,
  MessageSquare,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import { useAchilles } from '../../../store/AchillesContext';
import { canEditAsset, canViewAsset } from '../../../lib/permissions';
import type { WorkspaceAsset } from '../../../types/achilles';
import { Button } from '../../../components/ui/button';
import { Tooltip } from '../../../components/ui/tooltip';
import { UserAvatar } from '../../../components/ui/UserAvatar';

export const DocView: React.FC<{ asset: WorkspaceAsset; canEdit?: boolean }> = ({
  asset,
  canEdit: canEditProp,
}) => {
  const {
    currentUser,
    users,
    assets,
    spaces,
    teams,
    baseRecords,
    openWorkspaceAsset,
    getUserById,
    setCopilotOpen,
    sendCopilotPrompt,
    showToast,
  } = useAchilles();

  const canEdit = canEditProp ?? canEditAsset(currentUser, asset, spaces, teams);
  const isGuestCommenter = asset.guests.some(
    (g) =>
      g.email.toLowerCase() === currentUser.email.toLowerCase() &&
      (g.role === 'Commenter' || g.role === 'Editor')
  );
  const canComment =
    canEdit ||
    isGuestCommenter ||
    (currentUser.orgRole !== 'guest' && canViewAsset(currentUser, asset, spaces, teams));

  const [suggestionMode, setSuggestionMode] = useState(true);
  const [suggestionState, setSuggestionState] = useState<'pending' | 'accepted' | 'rejected'>('pending');
  const [docNote, setDocNote] = useState(
    'Our Q4 release brings together product, design, and customer operations around three customer-facing improvements: simplified onboarding, faster reporting, and clearer team handoffs across workspaces.'
  );
  // Seed comment authors are the first two non-guest users other than the owner.
  const seedCommenterId =
    users.find((u) => u.id !== asset.ownerId && u.orgRole !== 'guest')?.id ?? asset.ownerId;
  const secondSeedCommenterId =
    users.find((u) => u.id !== asset.ownerId && u.id !== seedCommenterId && u.orgRole !== 'guest')
      ?.id ?? seedCommenterId;
  const [comments, setComments] = useState([
    {
      id: 'cm-1',
      authorId: seedCommenterId,
      time: '18m ago',
      text: 'Confirmed: the mobile navigation updates are ready for beta testing next Tuesday.',
      resolved: false,
    },
    {
      id: 'cm-2',
      authorId: secondSeedCommenterId,
      time: '9m ago',
      text: 'Love the embedded Product Roadmap widget right inside the doc — no more stale status tables!',
      resolved: false,
    },
  ]);
  const [newComment, setNewComment] = useState('');

  const embeddedBaseAsset = asset.embeddedBaseId
    ? assets.find((a) => a.id === asset.embeddedBaseId)
    : undefined;
  const canShowEmbeddedBase = Boolean(
    embeddedBaseAsset && canViewAsset(currentUser, embeddedBaseAsset, spaces, teams)
  );
  const embeddedBasePreview =
    embeddedBaseAsset && canShowEmbeddedBase
      ? baseRecords.filter((r) => r.tableId === embeddedBaseAsset.id).slice(0, 4)
      : [];

  const handleAddComment = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canComment || !newComment.trim()) return;
    setComments((prev) => [
      ...prev,
      {
        id: `cm-${Date.now()}`,
        authorId: currentUser.id,
        time: 'Just now',
        text: newComment.trim(),
        resolved: false,
      },
    ]);
    setNewComment('');
    showToast('Comment added', 'Anchored to document section.', 'info');
  };

  return (
    <div className="flex-1 flex flex-col lg:flex-row overflow-hidden bg-muted/25">
      {/* Document Editor Canvas */}
      <div className="flex-1 overflow-y-auto p-6 lg:p-8 pb-24">
        {/* Toolbar */}
        <div className="max-w-3xl mx-auto mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-4 py-2.5">
          <div className="flex items-center gap-2.5 text-xs">
            <span className="rounded border border-primary/25 bg-primary/10 px-2 py-0.5 font-mono text-xs font-medium text-primary tabular-nums">
              {canEdit ? 'Live Sync · 3 editors online' : 'Read-only preview'}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={!canEdit}
              onClick={() => setSuggestionMode((s) => !s)}
              className={
                suggestionMode
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/15'
                  : ''
              }
            >
              <GitPullRequest className="h-3.5 w-3.5" />
              Suggestion Mode: {suggestionMode ? 'ON' : 'OFF'}
            </Button>
          </div>
          <Button
            variant="copilot"
            size="sm"
            onClick={() => {
              setCopilotOpen(true);
              sendCopilotPrompt(`Summarize ${asset.title} and list open launch risks`);
            }}
          >
            <Sparkles className="h-3.5 w-3.5" />
            AI Writing Assist
          </Button>
        </div>

        {/* Paper Sheet */}
        <article className="max-w-3xl mx-auto rounded-lg border border-border bg-card p-7 sm:p-10 space-y-6">
          <div className="border-b border-border pb-4">
            <p className="text-xs font-mono text-muted-foreground mb-1">{asset.folder}</p>
            <h1 className="text-2xl font-bold tracking-[-0.02em] text-foreground">{asset.title}</h1>
            <p className="mt-2 text-xs text-muted-foreground">
              {canEdit ? (
                <>
                  Collaborative Document Editor · Type{' '}
                  <kbd className="px-1.5 py-0.5 rounded border border-border bg-muted font-mono text-[11px] text-foreground">
                    /
                  </kbd>{' '}
                  to embed Base tables, Sheets, or checklists
                </>
              ) : (
                'Shared Document · Read-only access (commenting enabled for reviewers)'
              )}
            </p>
          </div>

          <div className="space-y-2">
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              1. Launch Timeline &amp; Key Goals
            </h2>
            <textarea
              value={docNote}
              onChange={(e) => setDocNote(e.target.value)}
              disabled={!canEdit}
              readOnly={!canEdit}
              rows={3}
              className="w-full rounded-md border border-transparent hover:border-border focus:border-primary bg-transparent p-2 -mx-2 text-sm text-foreground/90 leading-relaxed focus:outline-none resize-none transition-colors disabled:opacity-90 disabled:cursor-default disabled:hover:border-transparent"
            />
          </div>

          {/* Interactive Suggestion Mode Tracked Change */}
          {suggestionMode && (
            <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] p-4">
              <div className="flex items-center justify-between gap-2 mb-2">
                <div className="flex items-center gap-2 text-xs">
                  <GitPullRequest className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                  <span className="font-semibold text-emerald-800 dark:text-emerald-300">
                    Tracked Suggestion by{' '}
                    {(users.find((u) => u.id !== asset.ownerId && u.orgRole !== 'guest') ?? currentUser).name}
                  </span>
                </div>
                {suggestionState === 'pending' ? (
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="default"
                      size="sm"
                      disabled={!canEdit}
                      onClick={() => {
                        setSuggestionState('accepted');
                        showToast('Suggestion accepted', 'Merged into live document.', 'success');
                      }}
                      className="bg-emerald-600 hover:bg-emerald-700 text-white"
                    >
                      <Check className="h-3.5 w-3.5" /> Accept
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!canEdit}
                      onClick={() => setSuggestionState('rejected')}
                    >
                      <X className="h-3.5 w-3.5" /> Reject
                    </Button>
                  </div>
                ) : (
                  <span className="text-xs font-semibold uppercase text-emerald-700 dark:text-emerald-300">
                    {suggestionState}
                  </span>
                )}
              </div>
              <p className="text-sm text-foreground/90 leading-relaxed">
                <span className="line-through text-rose-500/80 mr-1.5">
                  Send launch webinar invites 3 days before release.
                </span>
                <span className="bg-emerald-500/20 px-1 rounded font-medium text-foreground">
                  Send customer beta invites 2 weeks early and schedule follow-up office hours with Support and Marketing.
                </span>
              </p>
            </div>
          )}

          {/* Live Embedded Base Widget: shown when the doc links a Base the viewer can see */}
          {embeddedBaseAsset && canShowEmbeddedBase && (
            <div className="rounded-lg border border-border bg-background overflow-hidden">
              <div className="px-4 py-3 bg-muted/40 border-b border-border flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Database className="h-4 w-4 text-primary" />
                  <span className="text-sm font-semibold text-foreground">
                    Live Embedded Base · {embeddedBaseAsset.title}
                  </span>
                  <span className="rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                    Live Sync
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => openWorkspaceAsset(embeddedBaseAsset.id)}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline cursor-pointer"
                >
                  Open Full Base <ExternalLink className="h-3.5 w-3.5" />
                </button>
              </div>

              <div className="divide-y divide-border">
                {embeddedBasePreview.map((row) => (
                  <div key={row.id} className="px-4 py-3 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{row.title}</p>
                      <p className="text-xs text-muted-foreground tabular-nums mt-0.5">
                        {row.department} · Target {row.targetDate}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="rounded border border-border bg-muted/60 px-2 py-0.5 text-xs font-mono font-semibold text-muted-foreground tabular-nums">
                        {row.priority}
                      </span>
                      <span
                        className={`rounded-md px-2 py-0.5 text-xs font-medium ${
                          row.stage === 'Done'
                            ? 'border border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                            : row.stage === 'Review'
                              ? 'border border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                              : 'border border-primary/25 bg-primary/10 text-primary'
                        }`}
                      >
                        {row.stage}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </article>
      </div>

      {/* Inline Comments Rail */}
      <aside className="w-full lg:w-80 shrink-0 border-t lg:border-t-0 lg:border-l border-border bg-card flex flex-col">
        <div className="px-4 py-3 border-b border-border flex items-center justify-between">
          <span className="inline-flex items-center gap-2 text-sm font-semibold text-foreground tabular-nums">
            <MessageSquare className="h-4 w-4 text-primary" />
            Inline Comments ({comments.length})
          </span>
        </div>
        <div className="flex-1 overflow-y-auto p-3.5 space-y-3">
          {comments.map((c) => {
            const u = getUserById(c.authorId);
            return (
              <div
                key={c.id}
                className={`rounded-lg border p-3.5 transition-opacity ${
                  c.resolved
                    ? 'border-border opacity-55 bg-background/40'
                    : 'border-border bg-muted/35'
                }`}
              >
                <div className="flex items-center justify-between gap-2 mb-1.5">
                  <div className="flex items-center gap-2">
                    <UserAvatar user={u} size="xs" />
                    <span className="text-sm font-semibold text-foreground">{u.name}</span>
                  </div>
                  {canEdit ? (
                    <button
                      type="button"
                      onClick={() =>
                        setComments((prev) => prev.map((x) => (x.id === c.id ? { ...x, resolved: !x.resolved } : x)))
                      }
                      className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline inline-flex items-center gap-1 cursor-pointer"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {c.resolved ? 'Reopen' : 'Resolve'}
                    </button>
                  ) : (
                    c.resolved && (
                      <span className="text-xs text-muted-foreground inline-flex items-center gap-1">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        Resolved
                      </span>
                    )
                  )}
                </div>
                <p className="text-sm text-foreground/85 leading-relaxed">{c.text}</p>
                <p className="mt-1.5 text-xs text-muted-foreground tabular-nums">{c.time}</p>
              </div>
            );
          })}
        </div>
        <form data-phone-footer onSubmit={handleAddComment} className="p-3 border-t border-border flex gap-2">
          <input
            type="text"
            value={newComment}
            onChange={(e) => setNewComment(e.target.value)}
            disabled={!canComment}
            placeholder={canComment ? 'Add anchored comment...' : 'View-only access (comments disabled)'}
            className="flex-1 h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary disabled:opacity-60 disabled:cursor-not-allowed"
          />
          <Tooltip content="Post comment">
            <Button
              type="submit"
              variant="default"
              size="icon"
              disabled={!canComment || !newComment.trim()}
              aria-label="Post comment"
            >
              <Send className="h-4 w-4" />
            </Button>
          </Tooltip>
        </form>
      </aside>
    </div>
  );
};
