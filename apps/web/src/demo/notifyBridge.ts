import type { DemoNotifyDraft } from '../api/demoRuntimeTypes';
import type { DemoStore } from './store';

let activeStore: DemoStore | null = null;

export function setDemoNotifyStore(store: DemoStore | null): void {
  activeStore = store;
}

/**
 * Bridge for un-migrated modules (task triage, Base automations, approvals) to write to the demo
 * notification store. Callers gate the write on the `notifications` route (api/runtime.ts).
 */
export function demoNotify(
  draft: DemoNotifyDraft,
  options?: { store?: DemoStore }
): void {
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
    groupKey: draft.groupKey ?? null,
    groupSeq: draft.groupSeq ?? null,
    once: draft.once,
  });
}
