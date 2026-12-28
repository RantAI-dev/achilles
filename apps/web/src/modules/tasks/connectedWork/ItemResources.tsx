import React from 'react';
import type { ItemSurfaceProps } from '../workSurface';
import { ItemAttachmentsSection } from './ItemAttachmentsSection';
import { ItemLinkedResourcesSection } from './ItemLinkedResourcesSection';
import { useDemoItemResources } from './useDemoItemResources';

/**
 * Combined Attachments + Linked resources view backed by one shared hook and upload session.
 * WorkItemInspector calls useDemoItemResources directly to place the two sections separately.
 */
export const ItemResources: React.FC<ItemSurfaceProps> = (props) => {
  const state = useDemoItemResources(props);
  return (
    <div>
      <ItemAttachmentsSection state={state} />
      <ItemLinkedResourcesSection state={state} />
    </div>
  );
};
