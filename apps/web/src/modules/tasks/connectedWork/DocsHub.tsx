import React, { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  FileText,
  FolderOpen,
  Link2,
  Pin,
  PinOff,
  Plus,
  Unlink,
} from 'lucide-react';
import { formatMutationError } from '../../../api/errors';
import { useCreateAsset } from '../../../api/queries/useWorkspaceAssets';
import type { AssetResponse } from '../../../api/clients/workspace';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import type { WorkHubProps } from './WorkHub';
import { contextId, contextKind } from './itemRules';
import { useConnectedResources } from './useConnectedResources';
import { useConnectedWork } from './useConnectedWork';

function contextNameOf(props: WorkHubProps): string {
  const kind = contextKind(props.context);
  const id = contextId(props.context);
  if (kind === 'project') {
    return (
      props.projects.find((project) => project.id === id)?.name ??
      props.teams.contexts.find((ctx) => ctx.key === props.context)?.name ??
      'Project'
    );
  }
  return props.teams.contexts.find((ctx) => ctx.key === props.context)?.name ?? 'Product';
}

function contextArchived(props: WorkHubProps): boolean {
  if (contextKind(props.context) === 'project') {
    const id = contextId(props.context);
    return props.projects.find((p) => p.id === id)?.status === 'archived';
  }
  return Boolean(props.teams.contexts.find((ctx) => ctx.key === props.context)?.archived);
}

export const DocsHub: React.FC<WorkHubProps> = (props) => {
  const { state, actions } = useConnectedWork();
  const resources = useConnectedResources();
  const createAsset = useCreateAsset();
  const [createdAssets, setCreatedAssets] = useState<AssetResponse[]>([]);
  const [linkOpen, setLinkOpen] = useState(false);
  const [selectedDocId, setSelectedDocId] = useState('');
  const [newOpen, setNewOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newLocation, setNewLocation] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const contextName = contextNameOf(props);
  const archived = contextArchived(props);
  const canCreate = resources.canUseDocs && !archived;

  const docs = useMemo(() => {
    const byId = new Map<string, AssetResponse>();
    for (const doc of resources.docs) byId.set(doc.id, doc);
    for (const asset of createdAssets) {
      if (asset.kind === 'doc') byId.set(asset.id, asset);
    }
    return [...byId.values()];
  }, [resources.docs, createdAssets]);

  const docById = useMemo(() => new Map(docs.map((doc) => [doc.id, doc])), [docs]);

  const linked = useMemo(() => {
    const rows = state.contextDocLinks
      .filter((link) => link.context === props.context)
      .map((link) => ({ link, asset: docById.get(link.assetId) }))
      .filter((row): row is { link: typeof row.link; asset: AssetResponse } => Boolean(row.asset));
    return rows.sort(
      (a, b) =>
        Number(b.link.pinned) - Number(a.link.pinned) ||
        a.asset.title.localeCompare(b.asset.title) ||
        a.link.id.localeCompare(b.link.id)
    );
  }, [state.contextDocLinks, props.context, docById]);

  const linkedIds = useMemo(
    () => new Set(linked.map((row) => row.asset.id)),
    [linked]
  );
  const candidates = useMemo(
    () => docs.filter((doc) => !linkedIds.has(doc.id)),
    [docs, linkedIds]
  );

  const writableSpaces = useMemo(
    () => resources.spaces.filter((space) => space.access.canCreateAssets),
    [resources.spaces]
  );

  const openLinkDialog = () => {
    setFormError(null);
    setSelectedDocId(candidates[0]?.id ?? '');
    setLinkOpen(true);
  };

  const openNewDialog = () => {
    setFormError(null);
    setNewTitle('');
    setNewLocation('');
    setNewOpen(true);
  };

  const submitLink = () => {
    if (!selectedDocId) {
      setFormError('Choose a document to link.');
      return;
    }
    const error = actions.linkContextDoc(props.context, selectedDocId);
    if (error) {
      setFormError(error);
      return;
    }
    setLinkOpen(false);
  };

  const submitNew = async (event: React.FormEvent) => {
    event.preventDefault();
    const title = newTitle.trim();
    if (!title) {
      setFormError('Enter a document title.');
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      const asset = await createAsset.mutateAsync({
        kind: 'doc',
        title,
        spaceId: newLocation || null,
      });
      setCreatedAssets((prev) => [...prev.filter((row) => row.id !== asset.id), asset]);
      const error = actions.linkContextDoc(props.context, asset.id);
      if (error) {
        setFormError(error);
        return;
      }
      setNewOpen(false);
    } catch (err) {
      setFormError(formatMutationError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-background">
      <div className="mx-auto w-full max-w-5xl px-4 pb-24 pt-5 sm:px-6">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-lg font-semibold tracking-[-0.01em] text-foreground">
              <FileText className="h-4.5 w-4.5 text-primary" />
              Documents
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {contextName} · {linked.length} {linked.length === 1 ? 'document' : 'documents'} linked
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {resources.canUseDocs && (
              <Button variant="outline" size="md" onClick={openLinkDialog}>
                <Link2 className="h-4 w-4" />
                Link existing
              </Button>
            )}
            {canCreate && (
              <Button variant="default" size="md" onClick={openNewDialog}>
                <Plus className="h-4 w-4" />
                New doc
              </Button>
            )}
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm">
          <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 text-muted-foreground">
            Files stay in their original Workspace location. Linking keeps their permissions and never
            copies or deletes the original.
          </span>
          {resources.canUseWorkspace && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => resources.app.navigateToEntity('workspace')}
              className="h-9 shrink-0 max-sm:h-11"
            >
              Workspace
              <ArrowUpRight className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>

        {archived && (
          <p role="note" className="mt-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            This context is archived. Document links stay read-only.
          </p>
        )}

        {!resources.canUseDocs ? (
          <div className="mt-8 rounded-lg border border-dashed border-border py-12 text-center">
            <p className="text-sm font-medium text-foreground">Workspace documents are not available</p>
            <p className="mt-1 text-xs text-muted-foreground">
              You do not have permission to view documents in Workspace.
            </p>
          </div>
        ) : resources.docsLoading ? (
          <div role="status" aria-label="Loading documents" className="mt-5 space-y-2">
            {[0, 1, 2].map((row) => (
              <div key={row} className="h-14 animate-pulse rounded-lg bg-muted/40 motion-reduce:animate-none" />
            ))}
          </div>
        ) : resources.docsError ? (
          <div role="alert" className="mt-5 rounded-lg border border-border bg-card p-4 text-sm">
            <p className="text-muted-foreground">{formatMutationError(resources.docsError)}</p>
            <Button variant="outline" size="sm" className="mt-3" onClick={resources.refetchDocs}>
              Try again
            </Button>
          </div>
        ) : linked.length === 0 ? (
          <div className="mt-8 rounded-lg border border-dashed border-border py-12 text-center">
            <p className="text-sm font-medium text-foreground">No documents linked yet</p>
            <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
              Link an existing Workspace document or create a new one. You can pin links for this
              context and unlink them without touching the file.
            </p>
            {resources.canUseDocs && (
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                <Button variant="outline" size="md" onClick={openLinkDialog} disabled={candidates.length === 0}>
                  <Link2 className="h-4 w-4" />
                  Link existing
                </Button>
                {canCreate && (
                  <Button variant="default" size="md" onClick={openNewDialog}>
                    <Plus className="h-4 w-4" />
                    New doc
                  </Button>
                )}
              </div>
            )}
          </div>
        ) : (
          <ul className="mt-5 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
            {linked.map(({ link, asset }) => (
              <li key={link.id} className="flex flex-wrap items-center gap-3 px-3 py-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md bg-primary/10 text-primary">
                  <FileText className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={() => resources.app.openWorkspaceAsset(asset.id)}
                    className="min-h-9 max-w-full truncate text-left text-sm font-medium text-foreground underline decoration-transparent underline-offset-4 transition-colors hover:decoration-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 rounded"
                    aria-label={`Open ${asset.title}`}
                  >
                    {asset.title}
                  </button>
                  <p className="truncate text-xs text-muted-foreground">
                    {asset.space ? `Workspace · ${asset.space.name}` : 'Workspace · My Drive'}
                  </p>
                </div>
                {link.pinned && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                    <Pin className="h-3 w-3" />
                    Pinned
                  </span>
                )}
                {!archived && (
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="iconSm"
                      className="max-sm:h-11 max-sm:w-11"
                      aria-label={`${link.pinned ? 'Unpin' : 'Pin'} ${asset.title}`}
                      title={link.pinned ? 'Unpin from this context' : 'Pin to this context'}
                      onClick={() => actions.toggleContextDocPin(link.id)}
                    >
                      {link.pinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}
                    </Button>
                    <Button
                      variant="ghost"
                      size="iconSm"
                      className="max-sm:h-11 max-sm:w-11"
                      aria-label={`Unlink ${asset.title}`}
                      title="Unlink from this context (file stays in Workspace)"
                      onClick={() => actions.unlinkContextDoc(link.id)}
                    >
                      <Unlink className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="iconSm"
                      className="max-sm:h-11 max-sm:w-11"
                      aria-label={`Open in Workspace: ${asset.title}`}
                      title="Open original in Workspace"
                      onClick={() => resources.app.openWorkspaceAsset(asset.id)}
                    >
                      <ArrowUpRight className="h-4 w-4" />
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      <Dialog
        open={linkOpen}
        onOpenChange={(open) => {
          if (!open) setLinkOpen(false);
        }}
      >
        <DialogContent
          title="Link existing document"
          description="Everyone keeps their existing Workspace access. The file stays where it is."
        >
          <div className="space-y-3 p-4">
            {candidates.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                All available documents are already linked.
              </p>
            ) : (
              <fieldset className="max-h-72 space-y-1 overflow-y-auto">
                <legend className="sr-only">Available documents</legend>
                {candidates.map((doc) => (
                  <label
                    key={doc.id}
                    className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md px-2 py-2 text-sm hover:bg-accent"
                  >
                    <input
                      type="radio"
                      name="linked-document"
                      value={doc.id}
                      checked={selectedDocId === doc.id}
                      onChange={() => setSelectedDocId(doc.id)}
                      className="mt-0.5 accent-primary"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-foreground">{doc.title}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {doc.space ? `Workspace · ${doc.space.name}` : 'Workspace · My Drive'}
                      </span>
                    </span>
                  </label>
                ))}
              </fieldset>
            )}
            {formError && (
              <p role="alert" className="text-xs text-destructive">
                {formError}
              </p>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="outline" size="md" onClick={() => setLinkOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="default"
                size="md"
                disabled={candidates.length === 0}
                onClick={submitLink}
              >
                Link document
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={newOpen}
        onOpenChange={(open) => {
          if (!open && !busy) setNewOpen(false);
        }}
      >
        <DialogContent
          title="New document"
          description="Creates a real Workspace document and links it to this context."
        >
          <form className="space-y-3 p-4" onSubmit={(event) => void submitNew(event)}>
            <label className="block text-xs font-medium text-muted-foreground">
              Title
              <input
                value={newTitle}
                onChange={(event) => setNewTitle(event.target.value)}
                placeholder="Document title"
                aria-label="Document title"
                className="mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                autoFocus
              />
            </label>
            <label className="block text-xs font-medium text-muted-foreground">
              Workspace location
              <select
                value={newLocation}
                onChange={(event) => setNewLocation(event.target.value)}
                aria-label="Workspace location"
                className="mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <option value="">My Drive</option>
                {writableSpaces.map((space) => (
                  <option key={space.id} value={space.id}>
                    {space.name}
                  </option>
                ))}
              </select>
            </label>
            {formError && (
              <p role="alert" className="text-xs text-destructive">
                {formError}
              </p>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="outline" size="md" onClick={() => setNewOpen(false)} disabled={busy}>
                Cancel
              </Button>
              <Button variant="default" size="md" type="submit" disabled={busy}>
                {busy ? 'Creating…' : 'Create doc'}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
};
