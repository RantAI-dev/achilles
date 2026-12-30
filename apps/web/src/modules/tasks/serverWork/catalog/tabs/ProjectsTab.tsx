import { useMemo, useState } from 'react';
import { ArrowUpRight, FolderKanban, Link2, Search } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../../api/errors';
import type { WorkProduct, WorkProject } from '../../../../../api/clients/work/contexts';
import type { ServerNavigation } from '../../contract';
import { useCatalogApi, useLinkedProjects, useProjectItemsQuery, useProjectsQuery } from '../data';
import { collectWorkPages } from '../../pages';
import {
  canManageProductCandidate,
  canManageProjectCandidate,
  findUser,
  useDirectoryIdentity,
} from '../../contexts/identity';
import {
  Badge,
  CheckboxRow,
  EmptyState,
  ErrorState,
  Field,
  InlineAlert,
  LoadingState,
  ReadOnlyNotice,
  StatusNote,
  dialogContentClass,
  formatOn,
  inputClass,
  selectClass,
} from '../ui';
import { useNameLabel } from '../../unknownName';

export function ProjectsTab({ product, open }: { product: WorkProduct; open: ServerNavigation['open'] }) {
  const { currentUser, users, teams, isGuest } = useDirectoryIdentity();
  const nameLabel = useNameLabel();
  const { contexts, invalidate } = useCatalogApi();
  const linked = useLinkedProjects(product.id);
  const [linkOpen, setLinkOpen] = useState(false);
  const [scopeEntry, setScopeEntry] = useState<(typeof linked.entries)[number] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null);
  const canManageProduct =
    !isGuest && !product.isArchived && canManageProductCandidate(currentUser, product);

  const unlink = async (project: WorkProject) => {
    if (unlinkingId) return;
    setError(null);
    setStatus(null);
    setUnlinkingId(project.id);
    try {
      const latest = await contexts.getProject(project.id);
      const currentLinks = await collectWorkPages((cursor) =>
        contexts.listProjectProductLinks(project.id, { cursor }),
      );
      const next = currentLinks
        .filter((link) => link.productId !== product.id)
        .map((link) => ({
          productId: link.productId,
          mode: link.mode,
          itemIds: link.mode === 'all' ? [] : [...link.itemIds],
        }));
      await contexts.replaceProjectLinks(project.id, {
        expectedVersion: latest.version,
        links: next,
      });
      void invalidate();
      setStatus(`Unlinked ${project.name} from ${product.name}.`);
    } catch (err) {
      setError(
        isApiError(err, 'conflict')
          ? 'This project changed, or another linked product cannot be managed. Reload and try again.'
          : formatUserFacingError(err, 'The project link could not be removed. Try again.'),
      );
      if (isApiError(err, 'conflict')) void invalidate();
    } finally {
      setUnlinkingId(null);
    }
  };

  const entries = linked.entries.slice().sort((a, b) => a.project.name.localeCompare(b.project.name) || a.project.id.localeCompare(b.project.id));

  return (
    <div className="min-w-0 space-y-4 p-4 md:px-6">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
        <h2 className="text-base font-semibold tracking-[-0.01em] text-foreground">
          Linked projects{' '}
          <span className="text-sm font-normal tabular-nums text-fg-3">
            {linked.isSuccess ? entries.length : ''}
          </span>
        </h2>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!canManageProduct}
          onClick={() => { setError(null); setLinkOpen(true); }}
        >
          <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
          Link projects
        </Button>
      </div>
      <p className="text-xs text-fg-3">
        Linking a project brings in all of its current and future work. Use Scope to include only part of it.
      </p>
      {product.isArchived ? (
        <ReadOnlyNotice>Archived. Linked projects stay visible as read-only history.</ReadOnlyNotice>
      ) : !canManageProduct ? (
        <ReadOnlyNotice>
          View only. Ask a product manager to link projects or change contribution scope.
        </ReadOnlyNotice>
      ) : null}
      <InlineAlert>{error}</InlineAlert>
      {status && <StatusNote>{status}</StatusNote>}

      {linked.isPending ? (
        <LoadingState label="Loading linked projects…" />
      ) : linked.isError ? (
        <ErrorState
          error={linked.error}
          fallback="Linked projects could not be loaded."
          onRetry={() => void linked.refetch()}
        />
      ) : entries.length === 0 ? (
        <EmptyState>No linked projects for this product yet.</EmptyState>
      ) : (
        <div className="min-w-0 divide-y divide-border border-y border-border">
          {entries.map((entry) => {
            const { project } = entry;
            const lead = findUser(users, project.leadId);
            const archived = project.state === 'archived';
            const canManageLink =
              canManageProduct && !archived && canManageProjectCandidate(currentUser, project, teams);
            return (
              <div key={project.id} className="min-w-0 p-3">
                <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2">
                    <FolderKanban className="mt-0.5 h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
                    <div className="min-w-0">
                      <button
                        type="button"
                        onClick={() => open({ kind: 'project', id: project.id, tab: 'overview' })}
                        className="inline-flex max-w-full items-center gap-1 text-left text-[13px] font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <span className="truncate">{project.name}</span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
                      </button>
                      <p className="mt-0.5 text-[11px] text-fg-3">
                        {project.key} · Lead {nameLabel(project.leadId, lead?.name)}
                        {project.targetOn ? ` · Target ${formatOn(project.targetOn)}` : ''}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={entry.mode === 'all' ? 'blue' : 'purple'}>
                      {entry.mode === 'all' ? 'All work' : `Selected · ${entry.itemIds.length}`}
                    </Badge>
                    {archived && <Badge tone="gray">Archived</Badge>}
                    {canManageLink && (
                      <>
                        <Button type="button" size="sm" variant="ghost" onClick={() => setScopeEntry(entry)}>
                          Scope
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={Boolean(unlinkingId)}
                          aria-label={`Unlink ${project.name}`}
                          onClick={() => void unlink(project)}
                        >
                          {unlinkingId === project.id ? 'Unlinking…' : 'Unlink'}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
                {entry.mode === 'selected' && entry.itemIds.length > 0 && (
                  <p className="mt-1.5 truncate text-[11px] text-fg-3">
                    Selected items: {entry.itemIds.length} visible item{entry.itemIds.length === 1 ? '' : 's'} · new work does not join silently
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {linkOpen && (
        <LinkProjectsDialog
          product={product}
          linkedProjectIds={new Set(entries.map((entry) => entry.project.id))}
          onClose={() => setLinkOpen(false)}
        />
      )}
      {scopeEntry && (
        <ProjectScopeDialog
          product={product}
          entry={scopeEntry}
          onClose={() => setScopeEntry(null)}
          onSaved={() => {
            setScopeEntry(null);
            setStatus('Project scope saved.');
          }}
        />
      )}
    </div>
  );
}

function LinkProjectsDialog({
  product,
  linkedProjectIds,
  onClose,
}: {
  product: WorkProduct;
  linkedProjectIds: ReadonlySet<string>;
  onClose: () => void;
}) {
  const { contexts, invalidate } = useCatalogApi();
  const { users } = useDirectoryIdentity();
  const nameLabel = useNameLabel();
  const projectsQuery = useProjectsQuery();
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const projects = projectsQuery.data ?? [];
  const term = query.trim().toLowerCase();
  const candidates = useMemo(
    () =>
      projects
        .filter((project) => project.state !== 'archived' && !linkedProjectIds.has(project.id))
        .filter((project) => !term || project.name.toLowerCase().includes(term) || project.key.toLowerCase().includes(term))
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    [projects, linkedProjectIds, term],
  );

  const link = async (project: WorkProject) => {
    if (pendingId) return;
    setError(null);
    setPendingId(project.id);
    try {
      const latest = await contexts.getProject(project.id);
      const currentLinks = await collectWorkPages((cursor) =>
        contexts.listProjectProductLinks(project.id, { cursor }),
      );
      const next = currentLinks.map((entry) => ({
        productId: entry.productId,
        mode: entry.mode,
        itemIds: entry.mode === 'all' ? [] : [...entry.itemIds],
      }));
      if (!next.some((entry) => entry.productId === product.id)) {
        next.push({ productId: product.id, mode: 'all', itemIds: [] });
      }
      await contexts.replaceProjectLinks(project.id, {
        expectedVersion: latest.version,
        links: next,
      });
      void invalidate();
      onClose();
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        setError('This project changed, or another linked product cannot be managed. Reload and try again.');
        void invalidate();
      } else {
        setError(formatUserFacingError(err, 'The project could not be linked. Try again.'));
      }
    } finally {
      setPendingId(null);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pendingId && onClose()}>
      <DialogContent
        title="Link projects"
        description={`Link an existing project to ${product.name}. New links include all current and future work.`}
        className={dialogContentClass}
      >
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="space-y-3 border-b border-border px-5 py-3">
            <InlineAlert>{error}</InlineAlert>
            <label className="relative block">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" aria-hidden="true" />
              <input
                type="search"
                value={query}
                aria-label="Search projects"
                placeholder="Search project name or key"
                onChange={(event) => setQuery(event.target.value)}
                className={`${inputClass} pl-8`}
              />
            </label>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
            {projectsQuery.isPending ? (
              <LoadingState label="Loading projects…" />
            ) : projectsQuery.isError ? (
              <ErrorState error={projectsQuery.error} fallback="Projects could not be loaded." onRetry={() => void projectsQuery.refetch()} />
            ) : candidates.length === 0 ? (
              <EmptyState>No active unlinked projects are visible.</EmptyState>
            ) : (
              <ul className="divide-y divide-border">
                {candidates.map((project) => (
                  <li key={project.id} className="flex min-w-0 flex-wrap items-center gap-2 py-2.5">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[13px] font-medium text-foreground">{project.name}</p>
                      <p className="text-[11px] text-fg-3">{project.key} · {nameLabel(project.leadId, findUser(users, project.leadId)?.name)}</p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={Boolean(pendingId)}
                      aria-label={`Link ${project.name}`}
                      onClick={() => void link(project)}
                    >
                      {pendingId === project.id ? 'Linking…' : 'Link'}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="flex justify-end border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={Boolean(pendingId)} onClick={onClose}>Close</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}


function ProjectScopeDialog({
  product,
  entry,
  onClose,
  onSaved,
}: {
  product: WorkProduct;
  entry: { project: WorkProject; mode: string; itemIds: string[] };
  onClose: () => void;
  onSaved: () => void;
}) {
  const { contexts, invalidate } = useCatalogApi();
  const itemsQuery = useProjectItemsQuery(entry.project.id);
  // The version behind what the dialog shows; a refused save takes the newer one for the next try.
  const [version, setVersion] = useState(entry.project.version);
  const [mode, setMode] = useState(entry.mode === 'selected' ? 'selected' : 'all');
  const [itemIds, setItemIds] = useState<string[]>([...entry.itemIds]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const items = itemsQuery.data ?? [];
  const toggle = (id: string, checked: boolean) =>
    setItemIds((prev) => (checked ? [...new Set([...prev, id])] : prev.filter((value) => value !== id)));

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    if (mode === 'selected' && itemIds.length === 0) {
      setError('Select at least one visible project item for this product link.');
      return;
    }
    setError(null);
    setPending(true);
    try {
      const currentLinks = await collectWorkPages((cursor) =>
        contexts.listProjectProductLinks(entry.project.id, { cursor }),
      );
      const next = currentLinks.map((link) => ({
        productId: link.productId,
        mode: link.mode,
        itemIds: link.mode === 'all' ? [] : [...link.itemIds],
      }));
      const target = next.find((link) => link.productId === product.id);
      const value = { productId: product.id, mode, itemIds: mode === 'all' ? [] : [...itemIds] };
      if (target) Object.assign(target, value);
      else next.push(value);
      await contexts.replaceProjectLinks(entry.project.id, {
        expectedVersion: version,
        links: next,
      });
      void invalidate();
      onSaved();
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        setError('This project changed. Review its latest scope and save again.');
        await contexts.getProject(entry.project.id).then((latest) => setVersion(latest.version), () => {});
        void invalidate();
      } else {
        setError(formatUserFacingError(err, 'The project scope could not be saved. Try again.'));
      }
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title={`Scope in ${entry.project.name}`}
        description={`Choose which work contributes to ${product.name}. Selected links never add new items silently.`}
        className={dialogContentClass}
      >
        <form aria-label="Project scope" onSubmit={save} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <Field label="Contribution scope" htmlFor="project-scope-mode">
              <select id="project-scope-mode" value={mode} disabled={pending} onChange={(e) => setMode(e.target.value)} className={selectClass}>
                <option value="all">All current and future items</option>
                <option value="selected">Selected items only</option>
              </select>
            </Field>
            {mode === 'selected' && (
              <fieldset className="space-y-1 rounded-md border border-border p-2">
                <legend className="px-1 text-xs font-medium text-fg-2">Selected items</legend>
                {itemsQuery.isPending ? (
                  <LoadingState label="Loading project items…" className="py-2" />
                ) : itemsQuery.isError ? (
                  <ErrorState error={itemsQuery.error} fallback="Project items could not be loaded." onRetry={() => void itemsQuery.refetch()} />
                ) : items.length === 0 ? (
                  <p className="px-2 py-3 text-xs text-fg-3">No visible items in this project yet.</p>
                ) : (
                  <div className="max-h-56 overflow-y-auto">
                    {items.filter((item) => !item.isArchived).map((item) => (
                      <CheckboxRow
                        key={item.id}
                        id={`scope-item-${item.id}`}
                        checked={itemIds.includes(item.id)}
                        disabled={pending}
                        onChange={(checked) => toggle(item.id, checked)}
                      >
                        <span className="block truncate font-medium">{item.key} · {item.title}</span>
                        <span className="block text-[11px] text-fg-3">{item.typeKey} · {item.category}</span>
                      </CheckboxRow>
                    ))}
                  </div>
                )}
              </fieldset>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button type="submit" size="sm" disabled={pending}>{pending ? 'Saving…' : 'Save scope'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
