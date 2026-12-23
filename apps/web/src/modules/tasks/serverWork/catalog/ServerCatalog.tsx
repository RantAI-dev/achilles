import { useAccess } from '../../../../api/AccessProvider';
import type { ServerCatalogProps } from '../contract';
import { ErrorState } from './ui';
import { OverviewTab } from './tabs/OverviewTab';
import { CatalogTab } from './tabs/CatalogTab';
import { ProjectsTab } from './tabs/ProjectsTab';
import { DiscoveryTab } from './tabs/DiscoveryTab';
import { RoadmapTab } from './tabs/RoadmapTab';
import { ReleasesTab } from './tabs/ReleasesTab';
import { InsightsTab } from './tabs/InsightsTab';

export function ServerCatalog({ product, tab, open }: ServerCatalogProps) {
  const access = useAccess();
  if (access.route('tasks') !== 'api') {
    return (
      <div className="p-4">
        <ErrorState
          message="Product catalog, discovery, releases and insights are available only on the server API transport."
        />
      </div>
    );
  }
  switch (tab) {
    case 'catalog':
      return <CatalogTab product={product} open={open} />;
    case 'projects':
      return <ProjectsTab product={product} open={open} />;
    case 'discovery':
      return <DiscoveryTab product={product} open={open} />;
    case 'roadmap':
      return <RoadmapTab product={product} open={open} />;
    case 'releases':
      return <ReleasesTab product={product} open={open} />;
    case 'insights':
      return <InsightsTab product={product} open={open} />;
    case 'overview':
    default:
      return <OverviewTab product={product} open={open} />;
  }
}
