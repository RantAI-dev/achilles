// Work without an assignee, the manual order, mentions, images and notifications. Written before the
// build; do not edit to make them pass.
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { describeContract, expectErrorEnvelope, type ContractTarget } from './harness.ts';
import { type Notification, settle, waitForNotifications } from './notify-fixtures.ts';
import { json, orgWithRoles, person, type Person } from './org-fixtures.ts';
import { plainImage } from './workspace-asset-images-fixtures.ts';
import { bytesOf, readyPlainBlob } from './workspace-files-fixtures.ts';
import { newItem, newProject, workApi } from './work-v7-fixtures.ts';

setDefaultTimeout(60_000);

type Item = { id: string; key: string; title: string; assigneeId: string | null; version: number };
type Comment = { id: string; body: string; mentionIds: string[] };
type Page<T> = { data: T[]; nextCursor: string | null };
type Image = { blobId: string; width: number; height: number; contentType: string; sizeBytes: number };

/** An owner, two members and a guest around one project every member can read. */
async function company(t: ContractTarget) {
  const people = await orgWithRoles(t);
  const other = await person(t, 'member', people.orgId);
  const project = await json<{ id: string }>(await workApi(t, people.owner)('POST', '/projects', {
    ...newProject(people.owner.userId), visibility: 'company',
  }), 201);
  const create = (title: string, assignee: Person | null = null) => async (by: Person) =>
    json<Item>(await workApi(t, by)('POST', '/work-items', {
      ...newItem(''), title, projectId: project.id, assigneeId: assignee?.userId ?? null,
    }), 201);
  return { ...people, other, projectId: project.id, create };
}

const workRows = (list: Notification[]) => list.filter((n) => n.source === 'work');
const kinds = (list: Notification[]) => workRows(list).map((n) => n.kind).sort();
const waitFor = (t: ContractTarget, who: Person, kind: string) =>
  waitForNotifications(t, who, (list) => workRows(list).some((n) => n.kind === kind));

describeContract('tasks', (target) => {
  describe('work without an assignee', () => {
    test('is created with null or no assigneeId, filtered, assigned and unassigned', async () => {
      const { owner, member, create, projectId } = await company(target());
      const api = workApi(target(), member);
      const open = await create('Open')(member);
      expect(open.assigneeId).toBeNull();
      const { assigneeId: _, ...withoutKey } = { ...newItem(''), title: 'No key', projectId };
      expect((await json<Item>(await api('POST', '/work-items', withoutKey), 201)).assigneeId).toBeNull();
      const taken = await create('Taken', owner)(member);

      const titles = async (query: string) =>
        (await json<Page<Item>>(await api('GET', `/work-items?projectId=${projectId}&${query}`), 200)).data
          .map((row) => row.title).sort();
      expect(await titles('isUnassigned=true')).toEqual(['No key', 'Open']);
      expect(await titles('isUnassigned=false')).toEqual(['Taken']);

      const assigned = await json<Item>(await api('PATCH', `/work-items/${open.id}`, {
        expectedVersion: open.version, changes: { assigneeId: member.userId },
      }), 200);
      expect(assigned.assigneeId).toBe(member.userId);
      const cleared = await json<Item>(await api('PATCH', `/work-items/${open.id}`, {
        expectedVersion: assigned.version, changes: { assigneeId: null },
      }), 200);
      expect(cleared.assigneeId).toBeNull();
      // A change that does not name the assignee leaves it alone.
      const kept = await json<Item>(await api('PATCH', `/work-items/${taken.id}`, {
        expectedVersion: taken.version, changes: { title: 'Taken too' },
      }), 200);
      expect(kept.assigneeId).toBe(owner.userId);
    });

    test('outside a project stays with its reporter', async () => {
      const { member, other } = await company(target());
      const item = await json<Item>(await workApi(target(), member)('POST', '/work-items', {
        ...newItem(''), assigneeId: null,
      }), 201);
      await json(await workApi(target(), member)('GET', `/work-items/${item.id}`), 200);
      await expectErrorEnvelope(await workApi(target(), other)('GET', `/work-items/${item.id}`), 'not_found');
    });
  });

  describe('manual order', () => {
    test('moves work before and after another, pages in that order and leaves versions alone', async () => {
      const { member, create, projectId } = await company(target());
      const api = workApi(target(), member);
      const [a, b, c, d] = [
        await create('A')(member), await create('B')(member), await create('C')(member), await create('D')(member),
      ];
      const order = async () => {
        const out: string[] = [];
        let cursor: string | null = null;
        do {
          const query: string = `projectId=${projectId}&sort=rank&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
          const page: Page<Item> = await json<Page<Item>>(await api('GET', `/work-items?${query}`), 200);
          out.push(...page.data.map((row) => row.title));
          cursor = page.nextCursor;
        } while (cursor);
        return out.join('');
      };
      const rank = (item: Item, body: unknown) => api('POST', `/work-items/${item.id}/rank`, body);
      expect(await order()).toBe('ABCD');
      expect((await rank(d, { beforeId: a.id })).status).toBe(204);
      expect(await order()).toBe('DABC');
      expect((await rank(d, { afterId: b.id })).status).toBe(204);
      expect(await order()).toBe('ABDC');
      expect((await rank(a, { afterId: c.id })).status).toBe(204);
      expect(await order()).toBe('BDCA');
      // The same place again changes nothing, and new work goes last.
      expect((await rank(a, { afterId: c.id })).status).toBe(204);
      await create('E')(member);
      expect(await order()).toBe('BDCAE');
      expect((await json<Item>(await api('GET', `/work-items/${a.id}`), 200)).version).toBe(a.version);
      // Many moves into one gap still have room.
      for (let i = 0; i < 80; i++) await rank(i % 2 ? c : d, { afterId: b.id });
      expect(await order()).toBe('BCDAE');
    });

    test('refuses a bad body, itself, a hidden neighbour and a guest', async () => {
      const { member, other, guest, create } = await company(target());
      const item = await create('Mine')(member);
      const beside = await create('Beside')(member);
      const hidden = await json<Item>(await workApi(target(), other)('POST', '/work-items', newItem(other.userId)), 201);
      const rank = (who: Person, body: unknown) => workApi(target(), who)('POST', `/work-items/${item.id}/rank`, body);
      await expectErrorEnvelope(await rank(member, {}), 'invalid_request');
      await expectErrorEnvelope(await rank(member, { beforeId: beside.id, afterId: beside.id }), 'invalid_request');
      await expectErrorEnvelope(await rank(member, { beforeId: item.id }), 'invalid_request');
      await expectErrorEnvelope(await rank(member, { beforeId: hidden.id }), 'not_found');
      await expectErrorEnvelope(await rank(guest, { beforeId: beside.id }), 'not_found');
    });
  });

  describe('mentions', () => {
    test('offers and accepts only people who can read the item', async () => {
      const { owner, member, other, guest, create } = await company(target());
      const item = await create('Talk')(member);
      const api = workApi(target(), member);
      const offered = await json<Page<{ id: string; displayName: string; isGuest: boolean }>>(
        await api('GET', `/work-items/${item.id}/mention-candidates`), 200);
      const ids = offered.data.map((p) => p.id);
      expect(ids).toContain(owner.userId);
      expect(ids).toContain(other.userId);
      expect(ids).not.toContain(member.userId);
      expect(ids).not.toContain(guest.userId);

      const comment = await json<Comment>(await api('POST', `/work-items/${item.id}/comments`, {
        body: 'Look at this', mentionIds: [other.userId, other.userId],
      }), 201);
      expect(comment.mentionIds).toEqual([other.userId]);
      const listed = await json<Page<Comment>>(await api('GET', `/work-items/${item.id}/comments`), 200);
      expect(listed.data[0]!.mentionIds).toEqual([other.userId]);
      expect((await json<Comment>(await api('POST', `/work-items/${item.id}/comments`, { body: 'Plain' }), 201)).mentionIds).toEqual([]);
      await expectErrorEnvelope(await api('POST', `/work-items/${item.id}/comments`, {
        body: 'Hello', mentionIds: [guest.userId],
      }), 'invalid_request');
      await expectErrorEnvelope(await workApi(target(), guest)('GET', `/work-items/${item.id}/mention-candidates`), 'not_found');
    });
  });

  describe('images', () => {
    test('are handed out to who can read the item, and only when registered on it', async () => {
      const { member, other, guest, create } = await company(target());
      const item = await create('Picture')(member);
      const second = await create('No picture')(member);
      const blobId = await plainImage(target(), member);
      const post = (who: Person, id: string, blob: string) =>
        workApi(target(), who)('POST', `/work-items/${id}/images`, { blobId: blob });
      const get = (who: Person, id: string, blob = blobId) =>
        workApi(target(), who)('GET', `/work-items/${id}/images/${blob}/download`);

      await expectErrorEnvelope(await get(member, item.id), 'not_found');
      const image = await json<Image>(await post(member, item.id, blobId), 201);
      expect(image).toMatchObject({ blobId, width: 640, height: 480, contentType: 'image/png' });
      expect(Object.keys(image).sort()).toEqual(['blobId', 'contentType', 'height', 'sizeBytes', 'width']);
      await json(await post(member, item.id, blobId), 200);

      const link = await get(other, item.id);
      expect(link.headers.get('cache-control') ?? '').toContain('no-store');
      const { url } = await json<{ url: string }>(link, 200);
      expect(new URL(url).searchParams.get('response-content-disposition') ?? '').toStartWith('inline');
      expect((await target().external(url)).status).toBe(200);
      await expectErrorEnvelope(await get(other, second.id), 'not_found');
      await expectErrorEnvelope(await get(guest, item.id), 'not_found');
      // Somebody else's upload is not theirs to put on work.
      await expectErrorEnvelope(await post(other, second.id, blobId), 'not_found');
      await expectErrorEnvelope(await post(guest, item.id, blobId), 'not_found');
    });

    test('refuses bytes that are not a picture, and registers those of new work with it', async () => {
      const { member, create, projectId } = await company(target());
      const api = workApi(target(), member);
      const item = await create('Text')(member);
      const text = await readyPlainBlob(target(), member, { filename: 'a.txt', contentType: 'text/plain', bytes: bytesOf('hello') });
      await expectErrorEnvelope(await api('POST', `/work-items/${item.id}/images`, { blobId: text.blobId }), 'invalid_request');

      const blobId = await plainImage(target(), member);
      const body = { ...newItem(''), assigneeId: null, projectId, title: 'With image', description: `![shot](/v1/blobs/${blobId})` };
      await expectErrorEnvelope(await api('POST', '/work-items', { ...body, imageBlobIds: [blobId, text.blobId] }), 'invalid_request');
      const made = await json<Item>(await api('POST', '/work-items', { ...body, imageBlobIds: [blobId] }), 201);
      await json(await api('GET', `/work-items/${made.id}/images/${blobId}/download`), 200);
    });
  });

  describe('notifications', () => {
    test('tell the assignee, and nobody about their own act', async () => {
      const { owner, member, create } = await company(target());
      const item = await create('Ship it', member)(owner);
      const row = workRows(await waitFor(target(), member, 'work_assigned'))[0]!;
      expect(row).toMatchObject({
        kind: 'work_assigned', actorId: owner.userId, isRestricted: false,
        target: { type: 'work_item', id: item.id, parentId: null },
      });
      expect(row.preview).toBe(`${item.key} Ship it`);
      await create('My own', member)(member);
      await settle(target());
      expect(kinds(await waitForNotifications(target(), member, () => true))).toEqual(['work_assigned']);
      expect(kinds(await waitForNotifications(target(), owner, () => true))).toEqual([]);
    });

    test('a comment reaches the people of the item once, a mention instead of a comment', async () => {
      const { owner, member, other, create } = await company(target());
      const item = await create('Discuss', member)(owner);
      await waitFor(target(), member, 'work_assigned');
      const say = (who: Person, body: string, mentionIds: string[] = []) =>
        workApi(target(), who)('POST', `/work-items/${item.id}/comments`, { body, mentionIds });
      await json(await say(owner, 'First', [other.userId]), 201);
      await json(await say(owner, 'Second', [member.userId]), 201);

      const mention = workRows(await waitFor(target(), other, 'work_mention'));
      expect(mention.map((n) => n.kind)).toEqual(['work_mention']);
      expect(mention[0]!.preview).toBe(`${item.key}: First`);
      const mine = await waitForNotifications(target(), member, (list) =>
        kinds(list).includes('work_comment') && kinds(list).includes('work_mention'));
      expect(kinds(mine)).toEqual(['work_assigned', 'work_comment', 'work_mention']);
      expect(workRows(mine).find((n) => n.kind === 'work_comment')!.count).toBe(1);
      await settle(target());
      expect(kinds(await waitForNotifications(target(), owner, () => true))).toEqual([]);
    });

    test('a status change reaches the reporter and the watchers', async () => {
      const { owner, member, other, create } = await company(target());
      const item = await create('Move', member)(owner);
      await json(await workApi(target(), owner)('PUT', `/work-items/${item.id}/watchers`, { userIds: [other.userId] }), 200);
      const now = await json<Item>(await workApi(target(), member)('GET', `/work-items/${item.id}`), 200);
      await json(await workApi(target(), member)('POST', `/work-items/${item.id}/transition`, {
        expectedVersion: now.version, category: 'in_progress',
      }), 200);
      for (const who of [owner, other]) {
        const row = workRows(await waitFor(target(), who, 'work_status')).find((n) => n.kind === 'work_status')!;
        expect(row.preview).toBe(`${item.key} Move: In progress`);
        expect(row.actorId).toBe(member.userId);
      }
    });

    test('is restricted once the reader can no longer read the item', async () => {
      const { owner, member, create, projectId } = await company(target());
      await create('Secret soon', member)(owner);
      await waitFor(target(), member, 'work_assigned');
      const api = workApi(target(), owner);
      const project = await json<{ version: number }>(await api('GET', `/projects/${projectId}`), 200);
      await json(await api('PATCH', `/projects/${projectId}`, {
        expectedVersion: project.version, changes: { visibility: 'private' },
      }), 200);
      const rows = await waitForNotifications(target(), member, (list) => list.some((n) => n.isRestricted));
      expect(rows.find((n) => n.isRestricted)).toMatchObject({ preview: null, target: null, actorId: null });
    });
  });
});
