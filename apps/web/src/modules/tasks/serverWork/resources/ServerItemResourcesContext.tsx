import React, { createContext, useContext } from 'react';
import type { WorkItemDetail } from '../../../../api/clients/work/items';
import type { PersonOption } from '../items/people';
import {
  useServerItemResources,
  type ServerItemResourcesState,
} from './useServerItemResources';

interface ServerItemResourcesContextValue {
  state: ServerItemResourcesState;
  extras?: React.ReactNode;
}

const ServerItemResourcesContext = createContext<ServerItemResourcesContextValue | null>(null);

export interface ServerItemResourcesProviderProps {
  item: WorkItemDetail;
  people?: readonly PersonOption[];
  extras?: React.ReactNode;
  children: React.ReactNode;
}

/**
 * Mounts one useServerItemResources hook per work item so the top shortcut button, Attachments
 * section, and Linked resources section share a single links query and upload session.
 */
export const ServerItemResourcesProvider: React.FC<ServerItemResourcesProviderProps> = ({
  item,
  people,
  extras,
  children,
}) => {
  const state = useServerItemResources(item, people);
  return (
    <ServerItemResourcesContext.Provider value={{ state, extras }}>
      {children}
    </ServerItemResourcesContext.Provider>
  );
};

export function useOptionalServerItemResources(): ServerItemResourcesContextValue | null {
  return useContext(ServerItemResourcesContext);
}
