import React, { useMemo, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import {
  ArrowUpRight,
  Box,
  Check,
  ChevronDown,
  Layers,
  Lock,
  Plus,
  Search,
  Settings,
  X,
} from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useAchilles } from '../../store/AchillesContext';
import { canManageProject, canViewProject } from '../../lib/permissions';
import { usePhoneBack } from '../../lib/usePhoneBack';
import type { ModuleId } from '../../types/achilles';
import type { WorkDestination } from '../../modules/tasks/workSurface';
import { NewProjectDialog } from '../../modules/tasks/deliveryWork/ui/NewProjectDialog';
import { ServerCreateContext } from '../../modules/tasks/serverWork/ServerCreateContext';
import { canManageProjectCandidate } from '../../modules/tasks/serverWork/contexts/identity';
import { useServerPicker } from '../../modules/tasks/serverWork/useServerPicker';
import { useWorkFocusSetter } from '../../modules/tasks/useWorkFocus';
import { useWorkNavigation } from '../../modules/tasks/workShell/workNavStore';
import { useWorkSurface } from '../../modules/tasks/workShell/useWorkSurface';
import { useWorkTeams } from '../../modules/tasks/workTeams/useWorkTeams';
import { Button } from '../ui/button';
import { Dialog, DialogContent } from '../ui/dialog';
import { buildScopeTriggerTitle, isScopeAppliedToModule } from './projectScopeText';

export const MODULE_TITLES: Record<ModuleId, string> = {
  home: 'Home',
  agents: 'Agents',
  chat: 'Chat',
  mail: 'Mail',
  calendar: 'Calendar',
  meetings: 'Meetings',
  workspace: 'Workspace',
  tasks: 'Work',
  approvals: 'Requests',
  contacts: 'Contacts',
  admin: 'Admin',
};

interface PickerRow {
  kind: 'product' | 'project';
  id: string;
  key: string;
  name: string;
  private?: boolean;
  color?: string;
  canEdit?: boolean;
}

export const ProjectScopeMenu: React.FC = () => {
  const app = useAchilles();
  const access = useAccess();
  const { activeModule, currentUser, teams: orgTeams, projects } = app;
  const { setFocus } = useWorkFocusSetter();
  const workDemo = access.canAccess('tasks') && access.route('tasks') === 'demo';
  const accessTeams = useWorkTeams();
  const localNav = useWorkNavigation();
  const server = useServerPicker();
  const nav = server.enabled ? server.nav : localNav;
  const surface = useWorkSurface(nav.open);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  usePhoneBack(open, () => {
    setOpen(false);
    setQuery('');
  });
  const [productOpen, setProductOpen] = useState(false);
  const [productName, setProductName] = useState('');
  const [productProjects, setProductProjects] = useState<string[]>([]);
  const [productError, setProductError] = useState('');
  const [projectOpen, setProjectOpen] = useState(false);

  const viewableProjects = useMemo(
    () =>
      projects.filter(
        (project) => project.status !== 'archived' && canViewProject(currentUser, project, orgTeams),
      ),
    [projects, currentUser, orgTeams],
  );
  const localProducts = useMemo<PickerRow[]>(
    () =>
      accessTeams.contexts
        .filter((context) => context.key.startsWith('product:'))
        .map((context) => ({
          kind: 'product' as const,
          id: context.key.slice('product:'.length),
          key: '',
          name: context.name,
        }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    [accessTeams.contexts],
  );
  const localProjects = useMemo<PickerRow[]>(
    () =>
      viewableProjects
        .map((project) => ({
          kind: 'project' as const,
          id: project.id,
          key: project.key,
          name: project.name,
          private: project.visibility === 'private',
          color: project.color,
          canEdit: canManageProject(currentUser, project, orgTeams),
        }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    [viewableProjects, currentUser, orgTeams],
  );
  const serverProjects = useMemo<PickerRow[]>(() => {
    const byId = new Map(server.projectRecords.map((record) => [record.id, record]));
    return server.projects.map((row) => {
      const record = byId.get(row.id);
      return {
        ...row,
        canEdit: Boolean(record && canManageProjectCandidate(currentUser, record, orgTeams)),
      };
    });
  }, [server.projects, server.projectRecords, currentUser, orgTeams]);

  const productRows = server.enabled ? server.products : localProducts;
  const projectRows = server.enabled ? serverProjects : localProjects;
  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of [...productRows, ...projectRows]) {
      const key = row.name.trim().toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [productRows, projectRows]);

  const fallbackFocus =
    !accessTeams.focus &&
    app.activeProjectScope &&
    viewableProjects.some((project) => project.id === app.activeProjectScope)
      ? `project:${app.activeProjectScope}`
      : null;
  const focus = server.enabled ? server.nav.focusKey : accessTeams.focus ?? fallbackFocus;
  const focusRow = focus
    ? [...productRows, ...projectRows].find((row) => `${row.kind}:${row.id}` === focus)
    : undefined;
  const focusLabel = focusRow?.name ?? (focus ? 'Current focus' : 'All products & projects');
  const focusKind =
    focusRow?.kind ??
    (focus?.startsWith('product:') ? 'product' : focus?.startsWith('project:') ? 'project' : null);
  const isScopeAppliedModule = isScopeAppliedToModule(activeModule, {
    serverEnabled: server.enabled,
    access,
    isGuest: currentUser.orgRole === 'guest',
    focusKind,
  });
  const triggerTitle = buildScopeTriggerTitle({
    serverEnabled: server.enabled,
    access,
    isGuest: currentUser.orgRole === 'guest',
    hasProducts: server.enabled || (workDemo && accessTeams.enabled),
    focusKind,
    focusLabel,
  });

  const filteredProducts = productRows.filter((row) =>
    `${row.name} ${row.id}`.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const filteredProjects = projectRows.filter((row) =>
    `${row.name} ${row.key} ${row.id}`.toLowerCase().includes(query.trim().toLowerCase()),
  );

  const applyFocus = (key: string | null) => {
    setFocus(key as `product:${string}` | `project:${string}` | null);
  };

  const openWithFocus = (destination: WorkDestination, key: string) => {
    if (server.enabled) {
      nav.open(destination);
      return;
    }
    const replace =
      typeof window !== 'undefined' &&
      Boolean((window.history.state as { phonePage?: string } | null)?.phonePage);
    localNav.open(destination, { push: !replace, focus: key });
  };

  const selectFocus = (key: string | null) => {
    applyFocus(key);
    setOpen(false);
    const currentView = nav.state.view;
    if (!key) return;
    const [kind, id] = key.split(':') as ['product' | 'project', string];
    if (currentView.kind === 'product' && kind === 'project') {
      // Browsing a product: choosing a project narrows the product without leaving it.
      return;
    }
    if (currentView.kind === 'product' && kind === 'product' && currentView.id !== id) {
      openWithFocus({ kind: 'product', id, tab: 'catalog' }, key);
      return;
    }
    if (currentView.kind === 'project' && kind === 'project') {
      openWithFocus({ kind: 'project', id, tab: 'overview' }, key);
      return;
    }
    if (currentView.kind === 'project' && kind === 'product') {
      openWithFocus({ kind: 'product', id, tab: 'catalog' }, key);
    }
  };

  const focusAndOpen = (key: string) => {
    applyFocus(key);
    setOpen(false);
    const [kind, id] = key.split(':') as ['product' | 'project', string];
    openWithFocus(
      kind === 'product'
        ? { kind: 'product', id, tab: 'catalog' }
        : { kind: 'project', id, tab: 'overview' },
      key,
    );
  };

  const clearFocus = () => {
    applyFocus(null);
    setOpen(false);
  };

  const editProject = (row: PickerRow) => {
    setOpen(false);
    if (server.enabled) {
      server.nav.open({ kind: 'project', id: row.id, tab: 'settings' });
    } else {
      app.openEditProjectDialog(row.id);
    }
  };

  const submitProduct = (event: React.FormEvent) => {
    event.preventDefault();
    const name = productName.trim();
    if (!name) {
      setProductError('Enter a product name.');
      return;
    }
    if (productRows.some((row) => row.name.toLowerCase() === name.toLowerCase())) {
      setProductError('A product with this name already exists.');
      return;
    }
    const key = accessTeams.createProduct(name, productProjects);
    if (!key) {
      setProductError('Could not create this product in the current workspace.');
      return;
    }
    setProductOpen(false);
    setProductName('');
    setProductProjects([]);
    setProductError('');
    applyFocus(key);
    nav.open({ kind: 'product', id: key.slice('product:'.length), tab: 'catalog' });
  };

  const closeProductDialog = (next: boolean) => {
    setProductOpen(next);
    if (!next) {
      setProductError('');
      setProductName('');
      setProductProjects([]);
    }
  };

  const dialogSurface = useMemo(
    () => ({ ...surface, open: (destination: WorkDestination) => nav.open(destination) }),
    [surface, nav],
  );

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery('');
      }}
    >
      <div
        className={`inline-flex h-8 min-w-0 items-center rounded-lg transition-[background-color,color] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] shrink-0 ${
          focus
            ? isScopeAppliedModule
              ? 'bg-brand-soft text-brand-text'
              : 'bg-canvas-hover text-fg-2'
            : 'text-fg-2 hover:bg-canvas-hover hover:text-foreground'
        }`}
      >
        <Popover.Trigger
          title={triggerTitle}
          className={`h-full min-w-0 inline-flex items-center gap-1.5 text-[13.5px] font-medium transition-[transform,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
            focus ? 'pl-2.5 pr-1.5 rounded-l-lg' : 'px-2.5 rounded-lg'
          }`}
        >
          {focusRow?.kind === 'product' ? (
            <Box className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : focusRow?.kind === 'project' ? (
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: focusRow.color }}
              aria-hidden="true"
            />
          ) : (
            <Layers className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span className="truncate max-w-[min(47vw,180px)] md:max-w-[180px]">{focusLabel}</span>
          {focusRow?.private && <Lock className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />}
          <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden="true" />
        </Popover.Trigger>
        {focus && (
          <button
            type="button"
            onClick={clearFocus}
            aria-label="Clear focus"
            title="Clear focus"
            className="h-full px-1.5 rounded-r-lg inline-flex items-center justify-center opacity-70 hover:opacity-100 transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <Popover.Portal>
        <Popover.Positioner sideOffset={6} align="start" className="z-50">
          <Popover.Popup className="w-[min(340px,calc(100vw-16px))] rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-xl outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:scale-[0.96] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.96] data-[ending-style]:opacity-0">
            <label className="relative mx-1 mt-0.5 mb-1 flex h-9 items-center gap-2 rounded-lg border border-border bg-background px-2.5 focus-within:ring-2 focus-within:ring-ring/30">
              <Search className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return;
                  event.preventDefault();
                  const first = [...filteredProducts, ...filteredProjects][0];
                  if (first) selectFocus(`${first.kind}:${first.id}`);
                }}
                placeholder="Find a product or project"
                aria-label="Find a product or project"
                autoFocus
                className="h-full min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-fg-3"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  aria-label="Clear search"
                  className="grid h-6 w-6 place-items-center rounded text-fg-3 hover:bg-hover hover:text-foreground cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </label>

            <button
              type="button"
              onClick={clearFocus}
              className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors duration-150 cursor-pointer ${
                !focus ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-accent'
              }`}
            >
              <Layers className="h-4 w-4 shrink-0 opacity-75" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">All products &amp; projects</span>
              {!focus && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            </button>

            <div className="max-h-[min(56vh,420px)] overflow-y-auto">
              {server.enabled && server.loading && <p className="p-2 text-xs text-fg-3">Loading products and projects…</p>}
              {server.enabled && server.failed && <button type="button" className="p-2 text-xs text-brand-text"
                onClick={server.retry}>Couldn’t load all options. Try again</button>}
              <PickerGroup
                label="Products"
                count={filteredProducts.length}
                canCreate={(server.enabled || (workDemo && accessTeams.enabled)) && currentUser.orgRole !== 'guest'}
                onCreate={() => {
                  setOpen(false);
                  setProductError('');
                  setProductName('');
                  setProductProjects([]);
                  setProductOpen(true);
                }}
                createLabel="New product"
                rows={filteredProducts}
                selectedKey={focus}
                duplicateNames={duplicateNames}
                onSelect={(row) => selectFocus(`${row.kind}:${row.id}`)}
                onOpen={(row) => focusAndOpen(`${row.kind}:${row.id}`)}
              />
              <PickerGroup
                label="Projects"
                count={filteredProjects.length}
                canCreate={(server.enabled || workDemo) && currentUser.orgRole !== 'guest'}
                onCreate={() => {
                  setOpen(false);
                  setProjectOpen(true);
                }}
                createLabel="New project"
                rows={filteredProjects}
                selectedKey={focus}
                duplicateNames={duplicateNames}
                onSelect={(row) => selectFocus(`${row.kind}:${row.id}`)}
                onOpen={(row) => focusAndOpen(`${row.kind}:${row.id}`)}
                onEdit={editProject}
              />
            </div>

            <div className="mt-1 flex items-center gap-2 border-t border-border px-2.5 py-2 text-[11px] text-fg-3">
              <span>Select to filter</span>
              <span aria-hidden="true">·</span>
              <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
              <span>Focus &amp; open</span>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>

      <Dialog open={productOpen && !server.enabled} onOpenChange={closeProductDialog}>
        <DialogContent
          title="New product"
          description="A product can start with no projects and link them later."
          className="max-w-md p-0 overflow-hidden"
        >
          <form onSubmit={submitProduct} className="space-y-4 p-5">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-fg-2">Product name</span>
              <input
                value={productName}
                onChange={(event) => {
                  setProductName(event.target.value);
                  setProductError('');
                }}
                placeholder="e.g. Achilles"
                aria-label="Product name"
                autoFocus
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              />
            </label>
            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium text-fg-2">Projects (optional)</legend>
              <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-border p-2">
                {viewableProjects.length === 0 && (
                  <p className="text-xs text-fg-3">No projects available. You can link them later.</p>
                )}
                {viewableProjects.map((project) => {
                  const checked = productProjects.includes(project.id);
                  return (
                    <label key={project.id} className="flex min-h-8 cursor-pointer items-center gap-2 text-[13px] text-foreground">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setProductProjects((current) =>
                            checked ? current.filter((id) => id !== project.id) : [...current, project.id],
                          )
                        }
                        className="accent-primary"
                      />
                      <span className="truncate">{project.name}</span>
                      <span className="ml-auto shrink-0 text-[11px] tabular-nums text-fg-3">{project.key}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
            {productError && (
              <p role="alert" className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-3 py-2 text-xs text-[var(--ce-text)]">
                {productError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => closeProductDialog(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={!productName.trim()}>
                Create product
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <NewProjectDialog open={projectOpen && !server.enabled} onOpenChange={setProjectOpen} surface={dialogSurface} />
      {server.enabled && (productOpen || projectOpen) && (
        <ServerCreateContext
          kind={productOpen ? 'product' : 'project'}
          products={server.productRecords}
          onClose={() => {
            setProductOpen(false);
            setProjectOpen(false);
          }}
        />
      )}
    </Popover.Root>
  );
};

const PickerGroup: React.FC<{
  label: string;
  count: number;
  canCreate: boolean;
  createLabel: string;
  onCreate: () => void;
  rows: PickerRow[];
  selectedKey: string | null;
  duplicateNames: Map<string, number>;
  onSelect: (row: PickerRow) => void;
  onOpen: (row: PickerRow) => void;
  onEdit?: (row: PickerRow) => void;
}> = ({ label, count, canCreate, createLabel, onCreate, rows, selectedKey, duplicateNames, onSelect, onOpen, onEdit }) => {
  const ambiguous = (row: PickerRow) =>
    row.kind === 'project' && (duplicateNames.get(row.name.trim().toLowerCase()) ?? 0) > 1;
  return (
    <section className="mt-2" aria-label={label}>
      <div className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-fg-3">
        <span>{label}</span>
        <span className="tabular-nums">{count}</span>
        {canCreate && (
          <button
            type="button"
            onClick={onCreate}
            aria-label={createLabel}
            className="ml-auto inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-link hover:bg-accent cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New
          </button>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="px-2.5 py-2 text-xs text-fg-3">No matches</p>
      ) : (
        <div className="space-y-0.5">
          {rows.map((row) => {
            const key = `${row.kind}:${row.id}`;
            const selected = selectedKey === key;
            return (
              <div
                key={key}
                className={`group flex items-center gap-1 rounded-lg px-1.5 transition-colors ${
                  selected ? 'bg-primary/10' : 'hover:bg-accent/70'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelect(row)}
                  aria-label={`Focus on ${row.name}`}
                  className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-2 text-left cursor-pointer"
                >
                  {row.kind === 'product' ? (
                    <Box className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                  ) : (
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: row.color ?? '#64748b' }}
                      aria-hidden="true"
                    />
                  )}
                  <span className={`min-w-0 flex-1 truncate text-sm ${selected ? 'font-semibold text-primary' : 'font-medium text-foreground'}`}>
                    {row.name}
                  </span>
                  {ambiguous(row) && (
                    <span className="shrink-0 rounded border border-border/80 bg-muted/60 px-1 py-0.5 text-[10px] font-semibold text-muted-foreground">
                      {row.key}
                    </span>
                  )}
                  {row.private && <Lock className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
                  {selected && <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />}
                </button>
                {row.canEdit && onEdit && (
                  <button
                    type="button"
                    onClick={() => onEdit(row)}
                    aria-label={`Edit ${row.name}`}
                    title="Edit project"
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-fg-3 opacity-70 transition-colors hover:bg-background hover:text-foreground hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:w-11 cursor-pointer"
                  >
                    <Settings className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onOpen(row)}
                  aria-label={`Focus and open ${row.name}`}
                  title={`Focus and open ${row.name}`}
                  className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-fg-3 opacity-70 transition-colors hover:bg-background hover:text-foreground hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:w-11 cursor-pointer"
                >
                  <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
