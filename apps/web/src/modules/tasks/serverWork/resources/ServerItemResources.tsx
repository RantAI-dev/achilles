import React from 'react';
import type { WorkItemDetail } from '../../../../api/clients/work/items';
import type { PersonOption } from '../items/people';
import { ServerItemAttachmentsSection } from './ServerItemAttachmentsSection';
import { ServerItemLinkedResourcesSection } from './ServerItemLinkedResourcesSection';
import { sourceLabel } from './ServerResourceRow';
import { useServerItemResources } from './useServerItemResources';

export { sourceLabel };

export interface ServerItemResourcesProps {
  item: WorkItemDetail;
  people?: readonly PersonOption[];
  extras?: React.ReactNode;
}

/**
 * Combined Attachments + Linked resources view backed by one shared query and upload session.
 * Full detail pages mount ServerItemResourcesProvider to place the two sections separately.
 */
export const ServerItemResources: React.FC<ServerItemResourcesProps> = ({
  item,
  people,
  extras,
}) => {
  const state = useServerItemResources(item, people);
  return (
    <div>
      <ServerItemAttachmentsSection state={state} />
      <ServerItemLinkedResourcesSection state={state} extras={extras} />
    </div>
  );
};
