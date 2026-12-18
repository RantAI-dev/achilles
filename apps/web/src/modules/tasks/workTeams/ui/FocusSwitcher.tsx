import React, { useEffect, useMemo, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Box, Check, ChevronDown, FolderKanban, Layers, Link2, Plus, Users, X } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../../../components/ui/dialog';
import { cn } from '../../../../lib/cn';
import type { ContextKey, WorkContext, WorkTeams } from '../contract';
import { contextName, ContextGlyph, InlineAlert, openRoster } from './WorkTeamBits';

const rowClass =
  'flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

function ContextRow({
  context,
  focused,
  workTeams,
  onClose,
  onLinkProjects,
}: {
  context: WorkContext;
  focused: boolean;
  workTeams: WorkTeams;
  onClose: () => void;
  onLinkProjects?: (context: WorkContext) => void;
}) {
  const archived = context.archived;
  return (
    <div className={cn('flex items-center gap-1 rounded-lg px-1.5 py-1 transition-colors', focused ? 'bg-primary/10' : 'hover:bg-accent/70')}>
      {archived ? (
        <span className={cn(rowClass, 'cursor-default text-fg-3')}>
          <ContextGlyph context={context} className="h-5 w-5 rounded-md" />
          <span className="min-w-0 flex-1 truncate">{context.name}</span>
          <span className="shrink-0 rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] text-fg-3">Archived</span>
        </span>
      ) : (
        <button
          type="button"
          aria-label={`Focus on ${context.name}`}
          aria-pressed={focused}
          onClick={() => {
            workTeams.setFocus(context.key);
            onClose();
          }}
          className={cn(rowClass, focused ? 'font-semibold text-primary' : 'font-medium text-foreground')}
        >
          <ContextGlyph context={context} className="h-5 w-5 rounded-md" />
          <span className="min-w-0 flex-1 truncate">{context.name}</span>
          {focused && <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />}
        </button>
      )}
      {onLinkProjects && context.canManage && !archived && (
        <button
          type="button"
          onClick={() => onLinkProjects(context)}
          aria-label={`Link projects to ${context.name}`}
          title="Link projects"
          className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-fg-3 transition-colors duration-150 hover:bg-background hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}
      <button
        type="button"
        onClick={() => {
          openRoster(workTeams, context.key);
          onClose();
        }}
        aria-label={`Open Teams for ${context.name}`}
        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-fg-2 transition-colors duration-150 hover:bg-background hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <Users className="h-3.5 w-3.5" aria-hidden="true" />
        Teams
      </button>
    </div>
  );
}

function ProductDialog({
  open,
  onOpenChange,
  workTeams,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workTeams: WorkTeams;
  onCreated: (key: ContextKey) => void;
}) {
  const [name, setName] = useState('');
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const projects = useMemo(() => workTeams.contexts.filter((c) => c.key.startsWith('project:') && !c.archived), [workTeams.contexts]);

  useEffect(() => {
    if (!open) return;
    setName('');
    setProjectIds([]);
    setError(null);
  }, [open]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Enter a product name.');
      return;
    }
    const key = workTeams.createProduct(trimmed, projectIds);
    if (!key) {
      setError('The product could not be created. Check the name and linked projects.');
      return;
    }
    onOpenChange(false);
    onCreated(key);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md p-0 overflow-hidden" showCloseButton={false}>
        <form onSubmit={submit} className="flex flex-col">
          <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div className="min-w-0">
              <DialogTitle>New product</DialogTitle>
              <DialogDescription className="mt-1">
                Create a product on its own, then link the projects that contribute to it. No other product features are added.
              </DialogDescription>
            </div>
            <DialogClose />
          </div>
          <div className="space-y-4 px-5 py-4">
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-foreground">Product name</span>
              <input
                type="text"
                autoFocus
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setError(null);
                }}
                placeholder="e.g. Developer portal"
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
              />
            </label>
            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium text-foreground">Projects contributing to this product</legend>
              <p className="text-[11px] text-fg-3">Optional. Only active projects you can see are offered.</p>
              <div className="max-h-48 space-y-0.5 overflow-y-auto rounded-lg border border-border p-1">
                {projects.length === 0 ? (
                  <p className="px-2 py-3 text-xs text-fg-3">No active projects are visible.</p>
                ) : (
                  projects.map((project) => {
                    const projectId = project.key.slice('project:'.length);
                    const checked = projectIds.includes(projectId);
                    return (
                      <label
                        key={project.key}
                        className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-foreground transition-colors duration-150 hover:bg-hover"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setProjectIds((prev) =>
                              prev.includes(projectId) ? prev.filter((id) => id !== projectId) : [...prev, projectId]
                            )
                          }
                          className="h-4 w-4 accent-primary"
                        />
                        <FolderKanban className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
                        <span className="truncate">{project.name}</span>
                      </label>
                    );
                  })
                )}
              </div>
            </fieldset>
            {error && <InlineAlert>{error}</InlineAlert>}
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!name.trim()}>
              Create product
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function LinkProjectsDialog({
  open,
  onOpenChange,
  workTeams,
  product,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workTeams: WorkTeams;
  product: WorkContext | null;
}) {
  const projects = useMemo(() => workTeams.contexts.filter((c) => c.key.startsWith('project:') && !c.archived), [workTeams.contexts]);
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !product) return;
    setProjectIds(workTeams.productProjects(product.key));
    setError(null);
    // Same draft rule as the team dialog: only a new open resets the checked projects.
  }, [open, product?.key]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!product) return;
    const problem = workTeams.updateProductProjects(product.key, projectIds);
    if (problem) {
      setError(problem);
      return;
    }
    onOpenChange(false);
  };

  return (
    <Dialog open={open && Boolean(product)} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md p-0 overflow-hidden" showCloseButton={false}>
        <form onSubmit={submit} className="flex flex-col">
          <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div className="min-w-0">
              <DialogTitle>Link projects</DialogTitle>
              <DialogDescription className="mt-1">
                Choose which visible projects contribute to {product?.name ?? 'this product'}. This only changes product links.
              </DialogDescription>
            </div>
            <DialogClose />
          </div>
          <div className="space-y-3 px-5 py-4">
            <div className="max-h-56 space-y-0.5 overflow-y-auto rounded-lg border border-border p-1">
              {projects.length === 0 ? (
                <p className="px-2 py-3 text-xs text-fg-3">No active projects are visible.</p>
              ) : (
                projects.map((project) => {
                  const projectId = project.key.slice('project:'.length);
                  const checked = projectIds.includes(projectId);
                  return (
                    <label
                      key={project.key}
                      className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-foreground transition-colors duration-150 hover:bg-hover"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setProjectIds((prev) =>
                            prev.includes(projectId) ? prev.filter((id) => id !== projectId) : [...prev, projectId]
                          )
                        }
                        className="h-4 w-4 accent-primary"
                      />
                      <FolderKanban className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
                      <span className="truncate">{project.name}</span>
                    </label>
                  );
                })
              )}
            </div>
            {error && <InlineAlert>{error}</InlineAlert>}
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm">
              Save links
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The Work focus control above the main work: pick a product or project, clear it, or jump to its Teams roster. */
export const FocusSwitcher: React.FC<{ teams: WorkTeams }> = ({ teams }) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [productOpen, setProductOpen] = useState(false);
  const [linkProduct, setLinkProduct] = useState<WorkContext | null>(null);
  const [pendingFocus, setPendingFocus] = useState<ContextKey | null>(null);
  useEffect(() => {
    if (!pendingFocus) return;
    if (!teams.contexts.some((c) => c.key === pendingFocus)) return;
    teams.setFocus(pendingFocus);
    setPendingFocus(null);
  }, [pendingFocus, teams]);
  if (!teams.enabled) return null;

  const focused = teams.contexts.find((c) => c.key === teams.focus) ?? null;
  const q = query.trim().toLowerCase();
  const products = teams.contexts.filter(
    (c) => c.key.startsWith('product:') && (!q || c.name.toLowerCase().includes(q))
  );
  const projects = teams.contexts.filter(
    (c) => c.key.startsWith('project:') && (!q || c.name.toLowerCase().includes(q))
  );

  const openProductDialog = () => {
    setOpen(false);
    setProductOpen(true);
  };

  const openLinkDialog = (context: WorkContext) => {
    setOpen(false);
    setLinkProduct(context);
  };

  return (
    <div className="flex min-h-10 shrink-0 items-center gap-1.5 border-b border-border px-6 max-md:min-h-12 max-md:px-3" aria-label="Work focus">
      <Popover.Root
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setQuery('');
        }}
      >
        <Popover.Trigger
          aria-label="All products & projects"
          className={cn(
            'inline-flex h-8 min-w-0 items-center gap-1.5 rounded-lg px-2 text-[13px] font-medium transition-[background-color,color,transform] duration-150 active:scale-[0.98] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-10',
            focused ? 'bg-brand-soft text-brand-text' : 'text-fg-2 hover:bg-hover hover:text-foreground'
          )}
        >
          {focused ? (
            <ContextGlyph context={focused} className="h-5 w-5 rounded-md" />
          ) : (
            <Layers className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span className="max-w-[220px] truncate max-md:max-w-[150px]">{focused ? focused.name : 'All products & projects'}</span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden="true" />
        </Popover.Trigger>
        {focused && (
          <button
            type="button"
            onClick={() => teams.setFocus(null)}
            aria-label="Clear focus"
            title="Clear focus"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-fg-3 transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-10 max-md:w-10"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
        <Popover.Portal>
          <Popover.Positioner sideOffset={6} align="start" className="z-50">
            <Popover.Popup className="w-[min(22rem,calc(100vw-1.5rem))] rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-xl outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:scale-[0.96] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.96] data-[ending-style]:opacity-0">
              <div className="px-2 py-1.5">
                <p className="text-xs font-semibold text-foreground">Products &amp; projects</p>
                <p className="text-[11px] text-fg-3">Select to filter work &amp; teams. Teams opens the roster.</p>
              </div>
              <label className="mx-1 mb-1.5 flex h-8 items-center gap-2 rounded-md border border-border bg-background px-2 text-xs text-fg-3 focus-within:ring-2 focus-within:ring-ring/30">
                <span className="sr-only">Find a product or project</span>
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Find a product or project"
                  className="min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-fg-3 focus:outline-none"
                />
              </label>
              <button
                type="button"
                aria-pressed={!teams.focus}
                onClick={() => {
                  teams.setFocus(null);
                  setOpen(false);
                }}
                className={cn(
                  'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                  !teams.focus ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-accent'
                )}
              >
                <Layers className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">All products &amp; projects</span>
                {!teams.focus && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
              </button>
              <div className="my-1 border-t border-border" />
              <div className="max-h-[min(26rem,55vh)] space-y-2 overflow-y-auto overscroll-contain">
                <div>
                  <div className="flex items-center justify-between gap-2 px-2 py-1">
                    <p className="text-xs font-medium text-fg-3">Products</p>
                    <button
                      type="button"
                      onClick={openProductDialog}
                      className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-primary transition-colors duration-150 hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      New product
                    </button>
                  </div>
                  {products.length === 0 ? (
                    <p className="px-2.5 py-1.5 text-xs text-fg-3">{q ? 'No products match.' : 'No products yet.'}</p>
                  ) : (
                    <div className="space-y-0.5">
                      {products.map((context) => (
                        <ContextRow
                          key={context.key}
                          context={context}
                          focused={teams.focus === context.key}
                          workTeams={teams}
                          onClose={() => setOpen(false)}
                          onLinkProjects={openLinkDialog}
                        />
                      ))}
                    </div>
                  )}
                </div>
                <div>
                  <p className="px-2 py-1 text-xs font-medium text-fg-3">Projects</p>
                  {projects.length === 0 ? (
                    <p className="px-2.5 py-1.5 text-xs text-fg-3">{q ? 'No projects match.' : 'No projects visible.'}</p>
                  ) : (
                    <div className="space-y-0.5">
                      {projects.map((context) => (
                        <ContextRow
                          key={context.key}
                          context={context}
                          focused={teams.focus === context.key}
                          workTeams={teams}
                          onClose={() => setOpen(false)}
                        />
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      {focused && focused.key.startsWith('project:') && (
        <span className="hidden shrink-0 items-center gap-1 text-xs text-fg-3 lg:inline-flex">
          <FolderKanban className="h-3.5 w-3.5" aria-hidden="true" />
          Work scope follows this project
        </span>
      )}
      {focused && focused.key.startsWith('product:') && (
        <span className="hidden shrink-0 items-center gap-1 text-xs text-fg-3 lg:inline-flex">
          <Box className="h-3.5 w-3.5" aria-hidden="true" />
          {contextName(teams.contexts, focused.key)}
        </span>
      )}
      <ProductDialog open={productOpen} onOpenChange={setProductOpen} workTeams={teams} onCreated={setPendingFocus} />
      <LinkProjectsDialog
        open={Boolean(linkProduct)}
        onOpenChange={(next) => {
          if (!next) setLinkProduct(null);
        }}
        workTeams={teams}
        product={linkProduct}
      />
    </div>
  );
};
