import type { ContractTarget } from './harness.ts';
import type { Person } from './org-fixtures.ts';
import { WEB_ORIGIN, freshIp } from './fixtures.ts';

export function workApi(target: ContractTarget, actor: Person) {
  return (method: string, path: string, body?: unknown, key = Bun.randomUUIDv7()) =>
    target.fetch('/v1' + path, {
      method,
      headers: {
        'x-forwarded-for': freshIp(),
        origin: WEB_ORIGIN,
        cookie: 'achilles_session=' + actor.cookie,
        'content-type': 'application/json',
        'idempotency-key': key,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
}

export const newProject = (leadId: string) => ({
  name: 'Q4 Launch', key: 'Q4L', visibility: 'private', leadId, ownerTeamId: null,
  description: '', color: '#2563eb', memberIds: [], targetOn: null,
});
export const newProduct = (ownerId: string) => ({
  name: 'Achilles', visibility: 'company', ownerId, memberIds: [], vision: '', audience: '',
});
export const newItem = (assigneeId: string) => ({
  title:'Review onboarding copy', typeKey:'task', projectId:null, teamId:null, parentId:null,
  assigneeId, priority:'medium', startOn:null, dueOn:null, productIds:[], featureIds:[], fieldValues:{},
});
export type WorkRow = { id: string; version: number; key: string; projectId: string | null; category: string };
