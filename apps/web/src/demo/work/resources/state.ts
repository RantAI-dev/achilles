import type { Schema, WorkState } from '../state';

export interface ResourceLinkRow {
  id: string;
  itemId: string;
  relation: 'origin' | 'reference';
  source: Schema['ResourceRef'];
  createdBy: string;
  createdAt: string;
  removedAt: string | null;
}

export interface CaptureRow {
  id: string;
  captureId: string;
  source: Schema['ResourceRef'];
  targetKind: string;
  targetId: string;
  sourceActionId: string | null;
  status: string;
  requestedBy: string;
  createdAt: string;
}

export interface ContextDocRow {
  id: string;
  contextKind: 'product' | 'project' | 'feature';
  contextId: string;
  assetId: string;
  revisionId: string | null;
  pinned: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ResourceExtras {
  links: Map<string, ResourceLinkRow>;
  captures: Map<string, CaptureRow>;
  contextDocs: Map<string, ContextDocRow>;
}

const extrasByState = new WeakMap<WorkState, ResourceExtras>();

export function getResourceExtras(state: WorkState): ResourceExtras {
  let extra = extrasByState.get(state);
  if (!extra) {
    extra = {
      links: new Map(),
      captures: new Map(),
      contextDocs: new Map(),
    };
    extrasByState.set(state, extra);
  }
  return extra;
}

export function sameRef(a: Schema['ResourceRef'], b: Schema['ResourceRef']): boolean {
  return (
    a.sourceModule === b.sourceModule &&
    a.resourceType === b.resourceType &&
    a.resourceId === b.resourceId &&
    (a.partType ?? null) === (b.partType ?? null) &&
    (a.partId ?? null) === (b.partId ?? null) &&
    (a.revisionId ?? null) === (b.revisionId ?? null)
  );
}

export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
