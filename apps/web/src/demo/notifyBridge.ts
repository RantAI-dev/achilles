import type { FeatureRoute } from '../api/access';
import type { DemoNotifyDraft } from '../api/demoRuntimeTypes';
import type { DemoStore } from './store';

let activeStore: DemoStore | null = null;

export function setDemoNotifyStore(store: DemoStore | null): void {
  activeStore = store;
}

/**
 * Bridge for un-migrated modules (task triage, Base automations, approvals) to write to the demo
 * notification store when `notifications` routes to `demo`. Does nothing in any other route.
 */
export function demoNotify(
  draft: DemoNotifyDraft,
  options?: { store?: DemoStore; route?: FeatureRoute }
): void {
  if (options?.route !== undefined && options.route !== 'demo') {
    return;
  }
  const store = options?.store ?? activeStore;
  if (!store) return;

  const membership = store.findActingMembership(draft.recipientId);
  if (!membership) return;

  store.notifications.ingestDraft(store, {
    recipientOrgId: membership.orgId,
    recipientUserId: draft.recipientId,
    kind: draft.kind,
    source: draft.source ?? 'demo',
    actorId: draft.actorId ?? null,
    target: {
      type: draft.target.type,
      id: draft.target.id,
      parentId: draft.target.parentId ?? null,
    },
    preview: draft.preview ?? null,
    groupKey: null,
    groupSeq: null,
  });
}
