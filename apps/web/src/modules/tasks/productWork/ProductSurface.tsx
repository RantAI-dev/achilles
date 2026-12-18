import React, { useEffect, useMemo, useState } from 'react';
import { Box, Calendar, FileText, Users } from 'lucide-react';
import { WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import type { ProductSurfaceProps } from '../workSurface';
import type { WorkContext } from '../workTeams/contract';
import { asProductKey, isProductKey } from './model/types';
import type { CatalogFilter, ProductKey } from './model/types';
import { useEnsureAllProducts, useProductWorkspace, useViewer, useWorkspacesMap, nowIso } from './ui/hooks';
import { Badge, Card, ReadOnlyNotice } from './ui/shared';
import { defaultCatalogFilter, CatalogTab } from './tabs/CatalogTab';
import { FeatureDetail } from './tabs/FeatureDetail';
import { OverviewTab } from './tabs/OverviewTab';
import { AllWorkTab } from './tabs/AllWorkTab';
import { ProjectsTab } from './tabs/ProjectsTab';
import { DiscoveryTab } from './tabs/DiscoveryTab';
import { RoadmapTab } from './tabs/RoadmapTab';
import { ReleasesTab } from './tabs/ReleasesTab';
import { InsightsTab } from './tabs/InsightsTab';
import { SettingsTab } from './tabs/SettingsTab';
import { useProductMembership } from './useProductMembership';

const NAV_TABS = [
  ['overview', 'Overview'],
  ['catalog', 'Catalog'],
  ['all-work', 'All Work'],
  ['projects', 'Projects'],
  ['discovery', 'Discovery'],
  ['roadmap', 'Roadmap'],
  ['releases', 'Releases'],
  ['insights', 'Insights'],
  ['settings', 'Settings'],
] as const;
type NavTab = (typeof NAV_TABS)[number][0];

function normalizeTab(value?: string): NavTab {
  const lower = (value ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!lower) return 'overview';
  return NAV_TABS.find(([key, label]) => key === lower || label.toLowerCase().replace(/\s+/g, '-') === lower)?.[0] ?? 'overview';
}

export const ProductSurface: React.FC<ProductSurfaceProps> = (props) => {
  const { currentUser } = useViewer();
  const productKey = asProductKey(props.productId);
  const context = props.teams.contexts.find((entry) => entry.key === productKey);
  if (!context) {
    return (
      <div className="flex h-full min-w-0 items-center justify-center overflow-y-auto bg-background p-4">
        <div className="w-full max-w-md">
          <Card title="Product not available">
            <p className="text-[13px] text-muted-foreground">
              This product is not in the visible workspace or access was removed.
            </p>
            <button
              type="button"
              onClick={() => props.open({ kind: 'portfolio' })}
              className="mt-3 rounded-md border border-border bg-background px-3 py-2 text-sm font-medium text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              Open Portfolio
            </button>
          </Card>
        </div>
      </div>
    );
  }
  return (
    <ProductSurfaceInner
      {...props}
      productKey={productKey}
      context={context as WorkContext & { key: ProductKey }}
      viewerId={currentUser.id}
    />
  );
};

const ProductSurfaceInner: React.FC<
  ProductSurfaceProps & {
    productKey: ProductKey;
    context: WorkContext & { key: ProductKey };
    viewerId: string;
  }
> = ({
  productKey,
  context,
  viewerId,
  teams,
  items,
  projects,
  open,
  tab,
}) => {
  const { currentUser, users, addTask, getUser } = useViewer();
  const productContexts = useMemo(
    () => teams.contexts.filter((entry) => isProductKey(entry.key)),
    [teams.contexts]
  );
  useEnsureAllProducts(viewerId, productContexts, users, items, projects);
  const workspace = useProductWorkspace(viewerId, context, users, items, projects);
  const workspaces = useWorkspacesMap();
  const membership = useProductMembership(teams);
  const [activeTab, setActiveTab] = useState<NavTab>(() => normalizeTab(tab));
  const [catalogFilter, setCatalogFilter] = useState<CatalogFilter>(defaultCatalogFilter);
  const [featureView, setFeatureView] = useState<{ id: string; tab?: string } | null>(null);

  useEffect(() => {
    setActiveTab(normalizeTab(tab));
    setFeatureView(null);
  }, [tab, productKey]);

  const canManage = context.canManage && !context.archived;
  const archived = context.archived;
  const clock = nowIso();
  const base = {
    productKey,
    productName: context.name,
    archived,
    canManage,
    workspace,
    viewerId,
    teams,
    items,
    projects,
    users,
    currentUser,
    getUser,
    addTask,
    open,
    workspaces,
    membership,
    today: WORKSPACE_TODAY_ISO,
    clock,
  };

  const openFeature = (id: string, featureTab?: string) => {
    setActiveTab('catalog');
    setFeatureView({ id, tab: featureTab });
  };
  const navigateTab = (next: string) => {
    if (next.startsWith('feature:')) {
      openFeature(next.slice('feature:'.length));
      return;
    }
    setFeatureView(null);
    setActiveTab(normalizeTab(next));
  };
  const external = (kind: 'calendar' | 'docs' | 'teams') => open({ kind, context: productKey });

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-y-auto bg-background text-foreground">
      <div className="mx-auto w-full min-w-0 max-w-6xl px-3 pb-8 pt-4 sm:px-6">
        <header className="min-w-0 border-b border-border pb-3">
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-2.5">
              <span className="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-border bg-card text-muted-foreground" aria-hidden="true">
                <Box className="h-4.5 w-4.5" />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="break-words text-xl font-semibold tracking-[-0.02em] text-foreground">
                    {context.name}
                  </h1>
                  {archived && <Badge tone="gray">Archived</Badge>}
                  {!context.canManage && <Badge tone="gray">View only</Badge>}
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Product workspace · {workspace.areas.length} area(s) · {workspace.features.length} feature(s)
                </p>
              </div>
            </div>
          </div>

          <nav aria-label="Product sections" className="mt-3 flex min-w-0 flex-wrap items-center gap-1">
            {NAV_TABS.map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-current={activeTab === key && !featureView ? 'page' : undefined}
                onClick={() => {
                  setFeatureView(null);
                  setActiveTab(key);
                }}
                className={
                  activeTab === key && !featureView
                    ? 'rounded-md bg-secondary px-2.5 py-1.5 text-[13px] font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40'
                    : 'rounded-md px-2.5 py-1.5 text-[13px] text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40'
                }
              >
                {label}
              </button>
            ))}
            <span className="mx-1 hidden h-4 w-px bg-border sm:inline-block" aria-hidden="true" />
            <button
              type="button"
              onClick={() => external('calendar')}
              className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[13px] text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <Calendar className="h-3.5 w-3.5" aria-hidden="true" />
              Calendar
            </button>
            <button
              type="button"
              onClick={() => external('docs')}
              className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[13px] text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <FileText className="h-3.5 w-3.5" aria-hidden="true" />
              Docs
            </button>
            <button
              type="button"
              onClick={() => external('teams')}
              className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[13px] text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <Users className="h-3.5 w-3.5" aria-hidden="true" />
              Teams
            </button>
          </nav>
        </header>

        <main className="min-w-0 pt-4">
          {archived ? (
            <div className="mb-4">
              <ReadOnlyNotice>
                Archived. This product is read-only; history and linked objects remain readable.
              </ReadOnlyNotice>
            </div>
          ) : !context.canManage ? (
            <div className="mb-4">
              <ReadOnlyNotice>
                View only. Ask a product manager to manage the catalog, strategy, links, feedback and releases.
              </ReadOnlyNotice>
            </div>
          ) : null}

          {activeTab === 'overview' && (
            <OverviewTab
              {...base}
              onOpenTab={(next) => {
                if (next.startsWith('feature:')) openFeature(next.slice('feature:'.length));
                else navigateTab(next);
              }}
            />
          )}

          {activeTab === 'catalog' &&
            (featureView ? (
              <FeatureDetail
                {...base}
                featureId={featureView.id}
                tab={featureView.tab}
                onBack={() => setFeatureView(null)}
                onOpenFeature={openFeature}
                onNavigateTab={navigateTab}
              />
            ) : (
              <CatalogTab
                {...base}
                filter={catalogFilter}
                onFilterChange={setCatalogFilter}
                onOpenFeature={openFeature}
              />
            ))}

          {activeTab === 'all-work' && (
            <AllWorkTab {...base} onOpenFeature={(id) => openFeature(id)} />
          )}
          {activeTab === 'projects' && <ProjectsTab {...base} />}
          {activeTab === 'discovery' && (
            <DiscoveryTab
              {...base}
              onOpenFeature={(id) => openFeature(id)}
              onNavigateTab={navigateTab}
            />
          )}
          {activeTab === 'roadmap' && (
            <RoadmapTab
              {...base}
              onOpenFeature={(id) => openFeature(id)}
              onNavigateTab={navigateTab}
            />
          )}
          {activeTab === 'releases' && (
            <ReleasesTab
              {...base}
              onOpenFeature={(id) => openFeature(id)}
              onNavigateTab={navigateTab}
            />
          )}
          {activeTab === 'insights' && <InsightsTab {...base} onNavigateTab={navigateTab} />}
          {activeTab === 'settings' && <SettingsTab {...base} onNavigateTab={navigateTab} />}
        </main>
      </div>
    </div>
  );
};
