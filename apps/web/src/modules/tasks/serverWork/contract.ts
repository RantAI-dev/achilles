import type { WorkProduct, WorkProject } from '../../../api/clients/work/contexts';
import type { WorkDestination } from '../workSurface';

export type ServerDestination = WorkDestination
  | { kind: 'team'; id: string; openOnly?: boolean; tab?: 'work' | 'members' | 'contexts' | 'intake' | 'calendar' }
  | { kind: 'my' | 'directory' };

export interface ServerNavigation {
  open: (destination: ServerDestination) => void;
}

export interface ServerContextsProps extends ServerNavigation {
  view: 'portfolio' | 'directory' | 'team' | 'settings' | 'roster';
  project?: WorkProject;
  product?: WorkProduct;
  teamId?: string;
  tab?: string;
}

export interface ServerDeliveryProps extends ServerNavigation {
  project: WorkProject;
  tab: string;
}

export interface ServerCatalogProps extends ServerNavigation {
  product: WorkProduct;
  tab: string;
}

export interface ServerRequestsProps extends ServerNavigation {
  teamId?: string;
}
