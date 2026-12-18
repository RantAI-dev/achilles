import type { ComponentType, ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useFeatureTransport } from '../../../api/RuntimeProvider';
import { createWorkContextsClient } from '../../../api/clients/work/contexts';
import { Button } from '../../../components/ui/button';
import type { ServerCatalogProps, ServerContextsProps, ServerDeliveryProps } from './contract';
import { useServerNavigation, useWorkQueryClient } from './navigation';
import { ServerAgenda, ServerDashboard, ServerDocs } from './ServerHub';

const projectTabs = ['overview', 'work', 'sprints', 'controls', 'handover'];
const productTabs = ['overview', 'catalog', 'work', 'projects', 'discovery', 'roadmap', 'releases', 'insights'];
const sharedTabs = ['teams', 'docs', 'calendar', 'dashboard', 'settings'];

interface PageProps {
  kind: 'product' | 'project';
  id: string;
  tab?: string;
  Contexts: ComponentType<ServerContextsProps>;
  Delivery: ComponentType<ServerDeliveryProps>;
  Catalog: ComponentType<ServerCatalogProps>;
  children: ReactNode;
}

export function ServerContextPage({ kind, id, tab, Contexts, Delivery, Catalog, children }: PageProps) {
  const { scope, open } = useServerNavigation();
  const client = createWorkContextsClient(useFeatureTransport('tasks'));
  const query = useQuery({
    queryKey: ['work', scope, kind, id],
    queryFn: async ({ signal }) => kind === 'product'
      ? { product: await client.getProduct(id, signal) }
      : { project: await client.getProject(id, signal) },
    retry: false,
  }, useWorkQueryClient());
  if (query.isPending) return <p role="status" className="p-4 text-sm">Loading {kind}…</p>;
  if (query.isError) return <div className="space-y-3 p-4 text-sm">
    <p role="alert">This {kind} is unavailable or you no longer have access.</p>
    <Button variant="outline" size="sm" onClick={() => void query.refetch()}>Retry</Button>
    <Button variant="ghost" size="sm" onClick={() => open({ kind: 'portfolio' })}>Open portfolio</Button>
  </div>;

  const { product, project } = query.data;
  const context = product ?? project;
  if (!context) return null;
  const tabs = [...(product ? productTabs : projectTabs), ...sharedTabs];
  const requested = tab === 'all-work' ? 'work' : tab;
  const active = requested && tabs.includes(requested) ? requested : 'overview';
  const readOnly = product ? product.isArchived : project?.state !== 'active';
  const hub = { id, kind, version: context.version, readOnly };
  function body() {
    switch (active) {
      case 'work': return children;
      case 'docs': return <ServerDocs {...hub} />;
      case 'calendar': return <ServerAgenda {...hub} />;
      case 'dashboard': return <ServerDashboard {...hub} />;
      case 'teams':
      case 'settings': return <Contexts view={active === 'teams' ? 'roster' : 'settings'} project={project} product={product} open={open} />;
      default: return product ? <Catalog product={product} tab={active} open={open} /> :
        project ? <Delivery project={project} tab={active} open={open} /> : null;
    }
  }
  return <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
    <header className="flex items-center gap-2 px-4 py-3">
      <h1 className="truncate text-lg font-semibold">{context.name}</h1>
      {readOnly && <span className="shrink-0 rounded bg-muted px-2 text-xs">Read only</span>}
    </header>
    <nav aria-label={kind === 'project' ? 'Project sections' : 'Product sections'}
      className="flex shrink-0 gap-1 overflow-x-auto border-b border-border px-3">
      {tabs.map(value => <button key={value} type="button" aria-current={value === active ? 'page' : undefined}
        onClick={() => open({ kind, id, tab: value })}
        className="min-h-10 shrink-0 border-b-2 border-transparent px-2 text-[13px] text-fg-2 hover:text-foreground aria-[current=page]:border-foreground aria-[current=page]:font-semibold aria-[current=page]:text-foreground">
        {value === 'work' && product ? 'All Work' : value.charAt(0).toUpperCase() + value.slice(1)}
      </button>)}
    </nav>
    <div key={JSON.stringify([scope, kind, id, active])} className="min-h-0 flex-1 overflow-auto pb-24 md:pb-0">
      {body()}
    </div>
  </div>;
}
