import React, { useMemo, useState } from 'react';
import { useAchilles } from '../../../../store/AchillesContext';
import { useIsPhone } from '../../../../lib/phone';
import type { DeliverySurfaceProps } from '../../workSurface';
import { usePortfolioData } from '../portfolioData';
import { computeObjectives } from '../workload';
import { EmptyState, PrimaryButton } from './shared';
import { NewProjectDialog } from './NewProjectDialog';
import { PortfolioHeader } from './portfolio/PortfolioHeader';
import { PortfolioTable } from './portfolio/PortfolioTable';
import { PortfolioGallery } from './portfolio/PortfolioGallery';
import { groupPortfolio, usePortfolioView, type PortfolioLayout } from './portfolio/portfolioView';

const LAYOUTS: PortfolioLayout[] = ['table', 'gallery'];

/** Every project the viewer can see, as a table by health, a gallery of cards or a roadmap. */
export const PortfolioSurface: React.FC<DeliverySurfaceProps> = (props) => {
  const { currentUser } = useAchilles();
  const isPhone = useIsPhone();
  const { rows: all, today } = usePortfolioData(props);
  // An old Objectives link lands on the table by product, where those roll-ups now live.
  const [view, setView] = usePortfolioView(
    currentUser.id,
    props.tab?.toLowerCase() === 'objectives' ? { layout: 'table', group: 'product' } : undefined
  );
  const [query, setQuery] = useState('');
  const [newOpen, setNewOpen] = useState(false);

  const productContexts = props.teams.contexts.filter((context) => context.key.startsWith('product:'));
  const objectives = useMemo(
    () =>
      computeObjectives(
        productContexts,
        props.teams.productProjects,
        all.filter((r) => !r.archived).map((r) => r.project.id),
        props.items,
        // Only visible ids are looked up, and each has a row.
        (id) => all.find((r) => r.project.id === id)!.delivery
      ),
    [productContexts, props.teams, all, props.items]
  );
  const productName = (key: string) => {
    const objective = objectives.find((o) => o.key === key);
    if (!objective) return productContexts.find((c) => c.key === key)?.name ?? key;
    return objective.total ? `${objective.name} · ${objective.done} of ${objective.total} done` : objective.name;
  };

  const q = query.trim().toLowerCase();
  const rows = all.filter(
    (r) =>
      (view.archived || !r.archived) &&
      (!view.product || r.products.includes(view.product)) &&
      (!q || r.project.name.toLowerCase().includes(q) || r.project.key.toLowerCase().includes(q))
  );
  const layouts = LAYOUTS;
  const layout = layouts.includes(view.layout) ? view.layout : 'table';
  const canCreate = currentUser.orgRole !== 'guest';
  const openProject = (id: string) => props.open({ kind: 'project', id, tab: 'overview' });

  const empty =
    all.length === 0 ? (
      <EmptyState action={canCreate ? <PrimaryButton onClick={() => setNewOpen(true)}>New project</PrimaryButton> : undefined}>
        No projects yet. Create a project to start tracking delivery.
      </EmptyState>
    ) : (
      <EmptyState>No projects match this view.</EmptyState>
    );

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <PortfolioHeader
        count={rows.length}
        view={{ ...view, layout }}
        onView={setView}
        layouts={layouts}
        products={productContexts.map((c) => ({ key: c.key, name: c.name }))}
        query={query}
        onQuery={setQuery}
        onCreate={() => setNewOpen(true)}
        canCreate={canCreate}
        isPhone={isPhone}
      />
      <div className={`min-h-0 flex-1 overflow-y-auto ${isPhone ? 'px-4 pb-24' : 'px-6 pb-6'}`}>
        {rows.length === 0 ? (
          <div className="py-6">{empty}</div>
        ) : layout === 'gallery' ? (
          <PortfolioGallery rows={rows} today={today} selectedId={null} onOpen={openProject} />
        ) : (
          <PortfolioTable
            groups={groupPortfolio(rows, view.group, productName)}
            today={today}
            selectedId={null}
            onOpen={openProject}
            empty={empty}
          />
        )}
      </div>
      <NewProjectDialog open={newOpen} onOpenChange={setNewOpen} surface={props} />
    </div>
  );
};
