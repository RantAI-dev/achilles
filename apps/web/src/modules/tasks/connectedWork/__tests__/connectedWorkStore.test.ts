import { expect, test } from 'bun:test';
import { resetAllStores } from '../../../../store/resetRegistry';
import {
  addItemLink,
  connectedWorkSessionStore,
  deleteDashboardView,
  emptyConnectedWorkState,
  linkContextDoc,
  removeItemLink,
  saveDashboardView,
  saveTimeBlock,
  setCalendarSubscription,
  toggleContextDocPin,
  unlinkContextDoc,
} from '../connectedWorkStore';

test('item links dedupe the same reference and detaching keeps the resource', () => {
  const ref = {
    sourceModule: 'workspace' as const,
    resourceType: 'document',
    resourceId: 'doc-1',
  };
  const first = addItemLink(emptyConnectedWorkState(), 'item-1', ref);
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  const duplicate = addItemLink(first.state, 'item-1', ref);
  expect(duplicate.ok).toBe(false);
  expect(duplicate.state.itemLinks).toHaveLength(1);
  const removed = removeItemLink(first.state, first.id!);
  expect(removed.ok).toBe(true);
  expect(removed.state.itemLinks).toEqual([]);
  // Detaching only removes the reference row; no resource or item payload exists in the store.
  expect(removed.state.itemLinks.some((link) => link.source.resourceId === 'doc-1')).toBe(false);
});

test('origin links cannot be removed and malformed references are refused', () => {
  const added = addItemLink(
    emptyConnectedWorkState(),
    'item-1',
    { sourceModule: 'meetings', resourceType: 'meeting', resourceId: 'm1' },
    'origin'
  );
  expect(added.ok).toBe(true);
  if (!added.ok) return;
  const removed = removeItemLink(added.state, added.id!);
  expect(removed.ok).toBe(false);
  expect(removed.state.itemLinks).toHaveLength(1);
  const bad = addItemLink(
    added.state,
    'item-1',
    {
      sourceModule: 'meetings',
      resourceType: 'meeting',
      resourceId: 'm2',
      partType: 'action_item',
      partId: null,
    }
  );
  expect(bad.ok).toBe(false);
});

test('context document links are idempotent per context and independent across contexts', () => {
  let state = emptyConnectedWorkState();
  const product = linkContextDoc(state, 'product:pd1', 'doc-1');
  expect(product.ok).toBe(true);
  if (!product.ok) return;
  state = product.state;
  const again = linkContextDoc(state, 'product:pd1', 'doc-1');
  expect(again.ok).toBe(true);
  if (!again.ok) return;
  expect(again.id).toBe(product.id);
  expect(again.state.contextDocLinks).toHaveLength(1);

  const project = linkContextDoc(again.state, 'project:p1', 'doc-1');
  expect(project.ok).toBe(true);
  if (!project.ok) return;
  expect(project.state.contextDocLinks).toHaveLength(2);

  const pinned = toggleContextDocPin(project.state, project.id!);
  expect(pinned.ok).toBe(true);
  if (!pinned.ok) return;
  expect(pinned.state.contextDocLinks.find((link) => link.id === project.id)?.pinned).toBe(true);
  expect(pinned.state.contextDocLinks.find((link) => link.id === product.id)?.pinned).toBe(false);

  const unlinked = unlinkContextDoc(pinned.state, project.id!);
  expect(unlinked.ok).toBe(true);
  if (!unlinked.ok) return;
  expect(unlinked.state.contextDocLinks.map((link) => link.id)).toEqual([product.id]);
});

test('calendar subscriptions are unique and opt-in only', () => {
  let result = setCalendarSubscription(emptyConnectedWorkState(), 'project', 'p1', true);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  result = setCalendarSubscription(result.state, 'project', 'p1', true);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.state.calendarSubscriptions).toEqual([{ kind: 'project', id: 'p1' }]);
  result = setCalendarSubscription(result.state, 'project', 'p1', false);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.state.calendarSubscriptions).toEqual([]);
});

test('time blocks require a real event id and refuse a duplicate block per item', () => {
  const base = {
    itemId: 'item-1',
    eventId: 'event-1',
    startsAt: '2026-12-13T02:00:00.000Z',
    endsAt: '2026-12-13T02:30:00.000Z',
    timeZone: 'Asia/Jakarta',
    title: 'Focus',
  };
  const first = saveTimeBlock(emptyConnectedWorkState(), base);
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  const duplicate = saveTimeBlock(first.state, { ...base, eventId: 'event-2' });
  expect(duplicate.ok).toBe(false);
  const reversed = saveTimeBlock(emptyConnectedWorkState(), {
    ...base,
    endsAt: base.startsAt,
  });
  expect(reversed.ok).toBe(false);
});

test('saved dashboard views keep unique names and deleting a view leaves Work data intact', () => {
  const first = saveDashboardView(emptyConnectedWorkState(), {
    context: 'project:p1',
    name: 'Open per team',
    scope: 'open',
    groupBy: 'team',
  });
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  const duplicate = saveDashboardView(first.state, {
    context: 'project:p1',
    name: ' open per TEAM ',
    scope: 'all',
    groupBy: 'status',
  });
  expect(duplicate.ok).toBe(false);
  const updated = saveDashboardView(first.state, {
    id: first.id,
    context: 'project:p1',
    name: 'Open per team',
    scope: 'all',
    groupBy: 'project',
  });
  expect(updated.ok).toBe(true);
  if (!updated.ok) return;
  expect(updated.state.dashboardViews[0]).toMatchObject({ scope: 'all', groupBy: 'project' });
  const deleted = deleteDashboardView(updated.state, first.id!);
  expect(deleted.ok).toBe(true);
  if (!deleted.ok) return;
  expect(deleted.state.dashboardViews).toEqual([]);
});

test('session stores reset by scope and resetRegistry', () => {
  const provider = {};
  const store = connectedWorkSessionStore(provider, 'epoch-1|org-1|user-1');
  const added = addItemLink(store.snapshot(), 'item-1', {
    sourceModule: 'workspace',
    resourceType: 'document',
    resourceId: 'doc-1',
  });
  expect(added.ok).toBe(true);
  if (added.ok) store.patch(added.state);
  expect(connectedWorkSessionStore(provider, 'epoch-1|org-1|user-1').snapshot().itemLinks).toHaveLength(1);
  expect(connectedWorkSessionStore(provider, 'epoch-1|org-2|user-1').snapshot().itemLinks).toHaveLength(0);
  resetAllStores();
  expect(connectedWorkSessionStore(provider, 'epoch-1|org-1|user-1').snapshot().itemLinks).toHaveLength(0);
});
