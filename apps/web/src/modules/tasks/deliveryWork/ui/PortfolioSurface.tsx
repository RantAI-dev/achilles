import React, { useMemo, useRef, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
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
import { PortfolioTimeline } from './portfolio/PortfolioTimeline';
import { ProjectPeek } from './portfolio/ProjectPeek';
import { PortfolioPhoneCards, PortfolioPhoneList } from './portfolio/PortfolioPhone';
import { groupPortfolio, usePortfolioView, type PortfolioLayout } from './portfolio/portfolioView';

const LAYOUTS: PortfolioLayout[] = ['table', 'gallery', 'timeline'];
// A roadmap needs the width; a phone gets the list and the cards.
const PHONE_LAYOUTS: PortfolioLayout[] = ['table', 'gallery'];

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
  const [peekId, setPeekId] = useState<string | null>(null);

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
    const parts = [objective.name, objective.total ? `${objective.done} of ${objective.total} done` : '', objective.archived ? 'Archived' : ''];
    return parts.filter(Boolean).join(' · ');
  };
  // A saved product that is gone no longer filters, and the sentence says All products again.
  const product = productContexts.some((c) => c.key === view.product) ? view.product : null;

  const q = query.trim().toLowerCase();
  const rows = all.filter(
    (r) =>
      (view.archived || !r.archived) &&
      (!product || r.products.includes(product)) &&
      (!q || r.project.name.toLowerCase().includes(q) || r.project.key.toLowerCase().includes(q))
  );
  const layouts = isPhone ? PHONE_LAYOUTS : LAYOUTS;
  const layout = layouts.includes(view.layout) ? view.layout : 'table';
  const canCreate = currentUser.orgRole !== 'guest';
  const openProject = (id: string) => props.open({ kind: 'project', id, tab: 'overview' });
  // A project opens beside the list first; a second click on it closes the peek again.
  // The control that opened the summary gets the focus back when it closes.
  const opener = useRef<HTMLElement | null>(null);
  const peek = (id: string) => {
    if (isPhone) return openProject(id);
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPeekId((current) => (current === id ? null : id));
  };
  const closePeek = () => {
    setPeekId(null);
    requestAnimationFrame(() => opener.current?.isConnected && opener.current.focus({ preventScroll: true }));
  };
  // A cause opens its item in place of the summary; the item hands the focus back to the project's row.
  const openCause = (id: string) => {
    setPeekId(null);
    opener.current?.focus({ preventScroll: true });
    props.open({ kind: 'item', id });
  };
  const peekRow = all.find((r) => r.project.id === peekId);

  const empty =
    all.length === 0 ? (
      <EmptyState action={canCreate ? <PrimaryButton onClick={() => setNewOpen(true)}>New project</PrimaryButton> : undefined}>
        No projects yet. Create a project to start tracking delivery.
      </EmptyState>
    ) : (
      <EmptyState>No projects match this view.</EmptyState>
    );

  return (
    <div className="relative flex h-full min-h-0 overflow-hidden bg-background">
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <PortfolioHeader
        count={rows.length}
        view={{ ...view, layout, product }}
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
        ) : isPhone ? (
          layout === 'gallery' ? (
            <PortfolioPhoneCards rows={rows} today={today} onOpen={peek} />
          ) : (
            <PortfolioPhoneList groups={groupPortfolio(rows, view.group, productName)} today={today} onOpen={peek} />
          )
        ) : layout === 'gallery' ? (
          <PortfolioGallery rows={rows} today={today} selectedId={peekId} onOpen={peek} />
        ) : layout === 'timeline' ? (
          <PortfolioTimeline rows={rows} today={today} selectedId={peekId} onOpen={peek} />
        ) : (
          <PortfolioTable
            groups={groupPortfolio(rows, view.group, productName, q ? [] : product ? [product] : productContexts.map((c) => c.key)).map((g) =>
              g.key.startsWith('product:')
                ? {
                    ...g,
                    emptyText: 'No projects in this product yet.',
                    action: (
                      <button
                        type="button"
                        aria-label={`Open ${productContexts.find((c) => c.key === g.key)?.name ?? 'product'}`}
                        onClick={() => props.open({ kind: 'product', id: g.key.slice('product:'.length), tab: 'overview' })}
                        className="ml-1 inline-grid h-7 w-7 place-items-center rounded-md align-middle text-fg-3 transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <ArrowUpRight className="h-3.5 w-3.5" />
                      </button>
                    ),
                  }
                : g
            )}
            today={today}
            selectedId={peekId}
            onOpen={peek}
            empty={empty}
          />
        )}
      </div>
    </div>
      {peekRow && !isPhone && (
        <ProjectPeek
          row={peekRow}
          today={today}
          onOpen={() => openProject(peekRow.project.id)}
          onOpenItem={openCause}
          onClose={closePeek}
        />
      )}
      <NewProjectDialog open={newOpen} onOpenChange={setNewOpen} surface={props} />
    </div>
  );
};
