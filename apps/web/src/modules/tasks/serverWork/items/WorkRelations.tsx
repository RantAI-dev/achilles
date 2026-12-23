import React from 'react';
import type { WorkItemDetail } from '../../../../api/clients/work/items';
import { Section } from '../../taskDetailParts';
import type { WorkRef } from './queries';
import { WorkRelationsDuplicate } from './WorkRelationsDuplicate';
import { WorkRelationsRelated } from './WorkRelationsRelated';

export interface WorkRelationsProps {
  detail: WorkItemDetail;
  getRef: (id: string | null | undefined) => WorkRef | undefined;
  onOpen: (id: string) => void;
}

/** Related items and the single duplicate link, mounted from the inspector's dependencies block. */
export const WorkRelations: React.FC<WorkRelationsProps> = ({ detail, getRef, onOpen }) => (
  <Section title="Related work">
    <WorkRelationsRelated detail={detail} getRef={getRef} onOpen={onOpen} />
    <WorkRelationsDuplicate detail={detail} getRef={getRef} onOpen={onOpen} />
  </Section>
);
