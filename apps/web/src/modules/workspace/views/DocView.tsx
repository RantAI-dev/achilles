import React, { useState } from 'react';
import {
  CheckCircle2,
  Database,
  ExternalLink,
  MessageSquare,
  Send,
  Sparkles,
} from 'lucide-react';
import { useAchilles } from '../../../store/AchillesContext';
import { isRefused } from '../../../api/errors';
import { useWorkspaceAsset } from '../../../api/queries/useWorkspaceAssets';
import type { WorkspaceAsset } from '../../../types/achilles';
import { Button } from '../../../components/ui/button';
import { Tooltip } from '../../../components/ui/tooltip';
import { UserAvatar } from '../../../components/ui/UserAvatar';

export const DocView: React.FC<{ asset: WorkspaceAsset; canEdit: boolean; canComment: boolean }> = ({
  asset,
  canEdit,
  canComment,
}) => {
  const {
    currentUser,
    baseRecords,
    openWorkspaceAsset,
    getUserById,
    setCopilotOpen,
    sendCopilotPrompt,
    showToast,
  } = useAchilles();

  const [docNote, setDocNote] = useState(
    'Our Q4 release brings together product, design, and customer operations around three customer-facing improvements: simplified onboarding, faster reporting, and clearer team handoffs across workspaces.'
  );
  const [comments, setComments] = useState<
    { id: string; authorId: string; time: string; text: string; resolved: boolean }[]
  >([]);
  const [newComment, setNewComment] = useState('');

  // The embed is read from the server by id: it shows only after the server answers for a
  // Base, never under a sample title. useWorkspaceAsset, not the editor hook, because the
  // embed needs only the answered row (title, kind), not share-link rights or editor content.
  const embeddedQuery = useWorkspaceAsset(asset.embeddedBaseId ?? null);
  // A disabled read (no workspace door) is idle-pending forever; it is not loading.
  const embeddedLoading = embeddedQuery.isPending && embeddedQuery.fetchStatus !== 'idle';
  const embeddedBase =
    embeddedQuery.data && !isRefused(embeddedQuery.error) && embeddedQuery.data.kind === 'base'
      ? embeddedQuery.data
      : null;
  const embeddedBasePreview = embeddedBase
    ? baseRecords.filter((r) => r.tableId === embeddedBase.id).slice(0, 4)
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
    showToast('Comment added', asset.title, 'info');
  };

  return (
    <div className="flex-1 flex flex-col lg:flex-row overflow-hidden bg-muted/25">
      {/* Document Editor Canvas */}
      <div className="flex-1 overflow-y-auto p-6 lg:p-8 pb-24">
        {/* Toolbar */}
        <div className="max-w-3xl mx-auto mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-4 py-2.5">
          <div className="flex items-center gap-2.5 text-xs">
            {!canEdit && (
              <span className="rounded border border-primary/25 bg-primary/10 px-2 py-0.5 font-mono text-xs font-medium text-primary tabular-nums">
                Read-only preview
              </span>
            )}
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
              {canEdit
                ? 'Document editor'
                : 'Shared Document · Read-only access (commenting enabled for reviewers)'}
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

          {/* Live Embedded Base Widget: shown only after the server answers for the linked Base */}
          {asset.embeddedBaseId && embeddedLoading && (
            <div
              role="status"
              aria-label="Loading embedded Base"
              className="rounded-lg border border-border bg-background px-4 py-6 text-center text-xs text-muted-foreground"
            >
              Loading embedded Base…
            </div>
          )}
          {asset.embeddedBaseId && !embeddedLoading && !embeddedBase && (
            <p className="rounded-lg border border-border bg-background px-4 py-3 text-xs text-muted-foreground">
              Embedded Base unavailable.
            </p>
          )}
          {embeddedBase && (
            <div className="rounded-lg border border-border bg-background overflow-hidden">
              <div className="px-4 py-3 bg-muted/40 border-b border-border flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Database className="h-4 w-4 text-primary" />
                  <span className="text-sm font-semibold text-foreground">
                    Embedded Base · {embeddedBase.title}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => openWorkspaceAsset(embeddedBase.id)}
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

      {/* Comments Rail */}
      <aside className="w-full lg:w-80 shrink-0 border-t lg:border-t-0 lg:border-l border-border bg-card flex flex-col">
        <div className="px-4 py-3 border-b border-border flex items-center justify-between">
          <span className="inline-flex items-center gap-2 text-sm font-semibold text-foreground tabular-nums">
            <MessageSquare className="h-4 w-4 text-primary" />
            Comments ({comments.length})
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
            placeholder={canComment ? 'Add a comment...' : 'View-only access (comments disabled)'}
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
