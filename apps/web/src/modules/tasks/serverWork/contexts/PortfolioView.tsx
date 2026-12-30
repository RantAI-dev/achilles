import React, { useMemo, useState } from 'react';
import { Archive, Box, FolderKanban, Plus, Search, Settings2 } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { PageHeader } from '../../../../components/layout/PageHeader';
import { formatUserFacingError, isRefused } from '../../../../api/errors';
import type { ServerDestination } from '../contract';
import { useProductsQuery, useProjectsQuery } from './data';
import { findUser, useDirectoryIdentity, visibilityLabel } from './identity';
import { countOf } from '../items/labels';
import { NewProductDialog } from './NewProductDialog';
import { NewProjectDialog } from './PortfolioDialogs';
import {
  Badge,
  EmptyState,
  ErrorState,
  InlineAlert,
  LoadingState,
  StatusNote,
} from './shared';
import { useNameLabel } from '../unknownName';

export const PortfolioView: React.FC<{ open: (destination: ServerDestination) => void }> = ({
  open,
}) => {
  const { users, teams, isGuest } = useDirectoryIdentity();
  const nameLabel = useNameLabel();
  const productsQuery = useProductsQuery();
  const projectsQuery = useProjectsQuery();
  const [search, setSearch] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [dialog, setDialog] = useState<'project' | 'product' | null>(null);
  const [createdNote, setCreatedNote] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const allProducts = productsQuery.isError ? [] : productsQuery.data ?? [];
  const allProjects = projectsQuery.isError ? [] : projectsQuery.data ?? [];
  const term = search.trim().toLowerCase();

  const filteredProducts = useMemo(
    () =>
      allProducts
        .filter((product) => showArchived || !product.isArchived)
        .filter((product) => {
          if (!term) return true;
          const owner = findUser(users, product.ownerId)?.name ?? '';
          return (
            product.name.toLowerCase().includes(term) ||
            owner.toLowerCase().includes(term) ||
            visibilityLabel(product.visibility).toLowerCase().includes(term)
          );
        })
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    [allProducts, showArchived, term, users],
  );

  const filteredProjects = useMemo(
    () =>
      allProjects
        .filter((project) => showArchived || project.state !== 'archived')
        .filter((project) => {
          if (!term) return true;
          const lead = findUser(users, project.leadId)?.name ?? '';
          const team = project.ownerTeamId
            ? teams.find((candidate) => candidate.id === project.ownerTeamId)?.name ?? ''
            : '';
          return (
            project.name.toLowerCase().includes(term) ||
            project.key.toLowerCase().includes(term) ||
            lead.toLowerCase().includes(term) ||
            team.toLowerCase().includes(term) ||
            visibilityLabel(project.visibility).toLowerCase().includes(term)
          );
        })
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    [allProjects, showArchived, term, users, teams],
  );

  const loading = productsQuery.isPending || projectsQuery.isPending;
  const refused =
    (productsQuery.isError && isRefused(productsQuery.error)) ||
    (projectsQuery.isError && isRefused(projectsQuery.error));
  const failed = productsQuery.isError || projectsQuery.isError;
  const failedMessage = formatUserFacingError(
    productsQuery.error ?? projectsQuery.error,
    'The portfolio could not be loaded. Try again.',
  );
  const retryAll = () => {
    void productsQuery.refetch();
    void projectsQuery.refetch();
  };

  const archiveCount = allProducts.filter((product) => product.isArchived).length +
    allProjects.filter((project) => project.state === 'archived').length;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <PageHeader
        title="Portfolio"
        leading={<span className="grid h-8 w-8 place-items-center rounded-lg border border-border bg-card text-fg-2" aria-hidden="true"><FolderKanban className="h-4 w-4" /></span>}
        className="max-md:h-auto max-md:px-4 max-md:flex-wrap max-md:gap-y-2 max-md:py-2.5"
      >
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isGuest || loading}
          onClick={() => {
            setActionError(null);
            setDialog('product');
          }}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          New product
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={isGuest || loading}
          onClick={() => {
            setActionError(null);
            setDialog('project');
          }}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          New project
        </Button>
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-12 md:px-6">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <label className="relative min-w-[180px] flex-1 sm:max-w-sm">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" aria-hidden="true" />
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search products and projects"
                aria-label="Search portfolio"
                className="h-9 w-full rounded-md border border-input bg-background pl-8 pr-3 text-sm text-foreground placeholder:text-fg-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
              />
            </label>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-pressed={showArchived}
              onClick={() => setShowArchived((value) => !value)}
            >
              <Archive className="h-3.5 w-3.5" aria-hidden="true" />
              {showArchived ? 'Hide archived' : 'Include archived'}
              {archiveCount > 0 && <span className="tabular-nums text-fg-3">{archiveCount}</span>}
            </Button>
          </div>

          <InlineAlert>{actionError}</InlineAlert>
          {createdNote && <StatusNote>{createdNote}</StatusNote>}
          {isGuest && (
            <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2" role="status">
              Guests can read visible portfolio items but cannot create products or projects.
            </p>
          )}

          {loading ? (
            <LoadingState label="Loading portfolio…" />
          ) : refused ? (
            <ErrorState
              denied
              message="The portfolio is unavailable for your current access."
            />
          ) : failed ? (
            <ErrorState message={failedMessage} onRetry={retryAll} />
          ) : (
            <>
              <section aria-labelledby="portfolio-projects-heading" className="space-y-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2 pt-2">
                  <h2 id="portfolio-projects-heading" className="text-[15px] font-semibold text-foreground">
                    Projects <span className="ml-1 text-xs font-normal tabular-nums text-fg-3">{filteredProjects.length}</span>
                  </h2>
                </div>
                {filteredProjects.length === 0 ? (
                  <EmptyState
                    action={
                      !isGuest ? (
                        <Button type="button" size="sm" onClick={() => setDialog('project')}>
                          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                          New project
                        </Button>
                      ) : undefined
                    }
                  >
                    {term || showArchived
                      ? 'No projects match the current search and archive filter.'
                      : 'No projects yet. Create a standalone project to start tracking delivery.'}
                  </EmptyState>
                ) : (
                  <ul aria-label="Projects" className="divide-y divide-border border-y border-border">
                    {filteredProjects.map((project) => {
                      const lead = findUser(users, project.leadId);
                      const ownerTeam = project.ownerTeamId
                        ? teams.find((team) => team.id === project.ownerTeamId)
                        : undefined;
                      const archived = project.state === 'archived';
                      return (
                        <li key={project.id} className="flex min-w-0 items-center gap-x-3 gap-y-1 py-3 max-md:flex-wrap">
                          <button
                            type="button"
                            onClick={() => open({ kind: 'project', id: project.id, tab: 'overview' })}
                            className="flex min-h-9 min-w-0 flex-1 items-center max-md:basis-[calc(100%-3.5rem)] gap-2.5 rounded-md text-left transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
                          >
                            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: project.color }} aria-hidden="true" />
                            <span className="min-w-0">
                              <span className="block truncate text-sm font-medium text-foreground">{project.name}</span>
                              <span className="block truncate text-xs text-fg-3">
                                {project.key} · Lead {nameLabel(project.leadId, lead?.name)}
                                {ownerTeam ? ` · Team ${ownerTeam.name}` : ''}
                              </span>
                            </span>
                          </button>
                          <span className="flex shrink-0 items-center gap-1.5 max-md:order-3 max-md:w-full max-md:pl-5">
                            {archived && <Badge tone="gray">Archived</Badge>}
                            <Badge tone={project.visibility === 'private' ? 'purple' : project.visibility === 'team' ? 'blue' : 'gray'}>
                              {visibilityLabel(project.visibility)}
                            </Badge>
                            <span className="text-xs tabular-nums text-fg-3">
                              {countOf(1 + project.memberIds.filter((id) => id !== project.leadId).length, 'member')}
                            </span>
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Project settings for ${project.name}`}
                            title="Project settings"
                            onClick={() => open({ kind: 'project', id: project.id, tab: 'settings' })}
                          >
                            <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              <section aria-labelledby="portfolio-products-heading" className="space-y-2 pt-2">
                <h2 id="portfolio-products-heading" className="text-[15px] font-semibold text-foreground">
                  Products <span className="ml-1 text-xs font-normal tabular-nums text-fg-3">{filteredProducts.length}</span>
                </h2>
                {filteredProducts.length === 0 ? (
                  <EmptyState
                    action={
                      !isGuest ? (
                        <Button type="button" size="sm" onClick={() => setDialog('product')}>
                          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                          New product
                        </Button>
                      ) : undefined
                    }
                  >
                    {term || showArchived
                      ? 'No products match the current search and archive filter.'
                      : 'No products yet. Create a product without linking any projects.'}
                  </EmptyState>
                ) : (
                  <ul aria-label="Products" className="divide-y divide-border border-y border-border">
                    {filteredProducts.map((product) => {
                      const owner = findUser(users, product.ownerId);
                      return (
                        <li key={product.id} className="flex min-w-0 items-center gap-x-3 gap-y-1 py-3 max-md:flex-wrap">
                          <button
                            type="button"
                            onClick={() => open({ kind: 'product', id: product.id, tab: 'overview' })}
                            className="flex min-h-9 min-w-0 flex-1 items-center max-md:basis-[calc(100%-3.5rem)] gap-2.5 rounded-md text-left transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
                          >
                            <Box className="h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
                            <span className="min-w-0">
                              <span className="block truncate text-sm font-medium text-foreground">{product.name}</span>
                              <span className="block truncate text-xs text-fg-3">
                                Owner {nameLabel(product.ownerId, owner?.name)}
                                {product.audience ? ` · ${product.audience}` : ''}
                              </span>
                            </span>
                          </button>
                          <span className="flex shrink-0 items-center gap-1.5 max-md:order-3 max-md:w-full max-md:pl-5">
                            {product.isArchived && <Badge tone="orange">Archived</Badge>}
                            <Badge tone={product.visibility === 'private' ? 'purple' : 'gray'}>
                              {visibilityLabel(product.visibility)}
                            </Badge>
                            <span className="text-xs tabular-nums text-fg-3">
                              {countOf(1 + product.memberIds.filter((id) => id !== product.ownerId).length, 'member')}
                            </span>
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Product settings for ${product.name}`}
                            title="Product settings"
                            onClick={() => open({ kind: 'product', id: product.id, tab: 'settings' })}
                          >
                            <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </>
          )}
        </div>
      </div>

      {dialog === 'project' && (
        <NewProjectDialog
          open
          onOpenChange={(next) => {
            if (!next) setDialog(null);
          }}
          products={allProducts}
          onCreated={(project) => {
            setActionError(null);
            setCreatedNote(`Created ${project.name} (${project.key}).`);
            open({ kind: 'project', id: project.id, tab: 'overview' });
          }}
        />
      )}
      {dialog === 'product' && (
        <NewProductDialog
          open
          onOpenChange={(next) => {
            if (!next) setDialog(null);
          }}
          onCreated={(product) => {
            setActionError(null);
            setCreatedNote(`Created ${product.name}.`);
            open({ kind: 'product', id: product.id, tab: 'overview' });
          }}
        />
      )}
    </div>
  );
};
