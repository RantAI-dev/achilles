import React, { useEffect, useMemo, useState } from 'react';
import { Box } from 'lucide-react';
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
import { PRODUCT_SECTIONS, sectionBarClass, sectionTabClass } from '../workShell/sectionTabs';
import { countOf } from '../serverWork/items/labels';

/** Teams, Docs and Calendar are pages of their own, so they never open as a tab here. */
type NavTab = Exclude<(typeof PRODUCT_SECTIONS)[number]['key'], 'teams' | 'docs' | 'calendar'>;

function normalizeTab(value?: string): NavTab {
  const lower = (value ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!lower) return 'overview';
  const key = PRODUCT_SECTIONS.find((section) => section.key === lower)?.key;
  return key && key !== 'teams' && key !== 'docs' && key !== 'calendar' ? key : 'overview';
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
      <div className="w-full min-w-0 pb-8 pt-4">
        <header className="min-w-0 border-b border-border px-4 md:px-6">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg cal-tone-blue bg-[var(--ce-bg)] text-[var(--ce-text)]" aria-hidden="true">
                <Box className="h-4.5 w-4.5" />
              </span>
              <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="break-words text-xl font-semibold tracking-[-0.02em] text-foreground">
                    {context.name}
                  </h1>
                  {archived && <Badge tone="gray">Archived</Badge>}
                  {!context.canManage && <Badge tone="gray">View only</Badge>}
                </div>
                <p className="text-xs text-muted-foreground">
                  {countOf(workspace.areas.length, 'area')} · {countOf(workspace.features.length, 'feature')}
                </p>
              </div>
            </div>
          </div>

          <nav aria-label="Product sections" className={sectionBarClass}>
            {PRODUCT_SECTIONS.map(({ key, label }) => (
              <button
                key={key}
                type="button"
                aria-current={activeTab === key && !featureView ? 'page' : undefined}
                onClick={() => {
                  if (key === 'calendar' || key === 'docs' || key === 'teams') {
                    external(key);
                    return;
                  }
                  setFeatureView(null);
                  setActiveTab(key);
                }}
                className={sectionTabClass(activeTab === key && !featureView)}
              >
                {label}
              </button>
            ))}
          </nav>
        </header>

        <main className="min-w-0 px-4 pt-4 md:px-6">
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
