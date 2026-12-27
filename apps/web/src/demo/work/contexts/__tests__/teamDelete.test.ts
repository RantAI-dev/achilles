import { describe, expect, test } from 'bun:test';
import { DemoStore, type OrgRole } from '../../../store';
import { createDemoFetchWithStore } from '../../../transport';

type Person = { userId: string; orgId: string; role: OrgRole; email: string; cookie: string };

function setup() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { browserSession: false, capabilities: [] });
  const fixtures = store.contractFixtures();
  async function make(orgId: string, role: OrgRole): Promise<Person> {
    const user = await fixtures.createUser({ orgId, role });
    const token = `session-${user.userId}`;
    store.createSession(token, user.userId, orgId);
    return { ...user, role, cookie: `achilles_session=${token}` };
  }
  function api(person: Person) {
    return async (method: string, path: string, body?: unknown) => {
      const headers: Record<string, string> = { cookie: person.cookie };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (method !== 'GET' && method !== 'DELETE') {
        headers['Idempotency-Key'] = `key-${crypto.randomUUID()}`;
      }
      const res = await fetch(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
    };
  }
  return { store, fixtures, make, api };
}

describe('demo team delete: Work guard, detach, team_detached, and open-request steps', () => {
  test('blocks open requests & open-request steps (409), detaches Work safely without exposing to other team leads', async () => {
    const { fixtures, make, api } = setup();
    const orgId = await fixtures.createOrg();
    const owner = await make(orgId, 'owner');
    const leadA = await make(orgId, 'member');
    const leadB = await make(orgId, 'member');
    const assignee = await make(orgId, 'member');
    const outsider = await make(orgId, 'member');
    const ownerApi = api(owner);
    const leadAApi = api(leadA);
    const leadBApi = api(leadB);
    const assigneeApi = api(assignee);
    const outsiderApi = api(outsider);

    const teamA = (await ownerApi('POST', '/v1/teams', {
      name: 'Alpha', handle: 'alpha', description: '', leadId: leadA.userId, autoSpace: false,
    })).body as { id: string };
    const teamB = (await ownerApi('POST', '/v1/teams', {
      name: 'Beta', handle: 'beta', description: '', leadId: leadB.userId, autoSpace: false,
    })).body as { id: string };

    // Visibility='team' project owned by teamA.
    const teamProj = (await ownerApi('POST', '/v1/projects', {
      key: 'ALP', name: 'Alpha Private', description: '', color: '#2563eb',
      visibility: 'team', leadId: leadA.userId, ownerTeamId: teamA.id, memberIds: [], targetOn: null,
    })).body as { id: string; version: number };

    // Link teamA to a product roster and pin it.
    const prod = (await ownerApi('POST', '/v1/products', {
      name: 'Core', vision: '', audience: '', visibility: 'company', ownerId: owner.userId, memberIds: [],
    })).body as { id: string };
    expect((await ownerApi('POST', `/v1/products/${prod.id}/teams`, {
      teamId: teamA.id, responsibility: 'Delivery', contactId: leadA.userId,
      participants: [{ userId: leadA.userId, roleLabel: 'Lead' }],
    })).status).toBe(201);
    expect((await ownerApi('PUT', `/v1/me/work-team-pins/${teamA.id}`)).status).toBe(204);

    // Standalone triage work item assigned to assignee under teamA.
    const item = (await ownerApi('POST', '/v1/work-items', {
      title: 'Alpha triage', typeKey: 'task', projectId: null, teamId: teamA.id,
      parentId: null, assigneeId: assignee.userId, priority: 'medium',
      startOn: null, dueOn: null, publishOn: null, productIds: [], featureIds: [], fieldValues: {},
    })).body as { id: string; version: number };
    const tr = await ownerApi('POST', `/v1/work-items/${item.id}/transition`, {
      category: 'triage', expectedVersion: 1,
    });
    expect(tr.status).toBe(200);
    const itemVerBefore = (tr.body as { version: number }).version;

    // Open work request targeting teamA -> blocks delete with 409 team_has_open_requests.
    const workReqRes = await assigneeApi('POST', '/v1/work-requests', {
      title: 'Alpha intake', description: '', projectId: null,
      destinationTeamId: teamA.id, priority: 'medium',
    });
    expect(workReqRes.status).toBe(201);
    const workReq = workReqRes.body as { id: string };
    const blocked1 = await ownerApi('DELETE', `/v1/teams/${teamA.id}`);
    expect(blocked1.status).toBe(409);
    expect((blocked1.body as { error: { code: string } }).error.code).toBe('team_has_open_requests');

    // Decline workReq so it finishes.
    expect((await leadAApi('POST', `/v1/work-requests/${workReq.id}/decide`, {
      expectedVersion: 1, decision: 'decline', reason: 'Closed',
    })).status).toBe(200);

    // Two-step service request: step 1 = teamA (approved), step 2 = owner (pending) -> STILL blocks delete!
    const svcReqRes = await assigneeApi('POST', '/v1/requests', {
      serviceId: 'system_access', title: 'Two-step', description: '',
      projectId: null, destinationTeamId: null, priority: 'medium', answers: {},
      approvers: [
        { name: 'Team A', approverId: null, teamId: teamA.id },
        { name: 'Final', approverId: owner.userId, teamId: null },
      ],
    });
    expect(svcReqRes.status).toBe(201);
    const svcReq = svcReqRes.body as { id: string; steps: Array<{ id: string; teamId: string | null; approverId: string | null }> };
    const teamAStep = svcReq.steps.find((s) => s.teamId === teamA.id)!;
    const finalStep = svcReq.steps.find((s) => s.approverId === owner.userId)!;
    expect((await leadAApi('POST', `/v1/requests/${svcReq.id}/decisions`, {
      stepId: teamAStep.id, expectedVersion: 1, decision: 'approve', reason: 'OK',
    })).status).toBe(200);

    const blocked2 = await ownerApi('DELETE', `/v1/teams/${teamA.id}`);
    expect(blocked2.status).toBe(409);
    expect((blocked2.body as { error: { code: string } }).error.code).toBe('team_has_open_requests');

    // Decline step 2 so svcReq finishes, then DELETE teamA succeeds (204).
    expect((await ownerApi('POST', `/v1/requests/${svcReq.id}/decisions`, {
      stepId: finalStep.id, expectedVersion: 2, decision: 'decline', reason: 'Done',
    })).status).toBe(200);

    expect((await ownerApi('DELETE', `/v1/teams/${teamA.id}`)).status).toBe(204);

    // Project ownerTeamId cleared & visibility='team' stays hidden from outsider.
    const projAfter = (await ownerApi('GET', `/v1/projects/${teamProj.id}`)).body as { ownerTeamId: string | null; version: number };
    expect(projAfter.ownerTeamId).toBeNull();
    expect(projAfter.version).toBe(teamProj.version + 1);
    expect((await outsiderApi('GET', `/v1/projects/${teamProj.id}`)).status).toBe(404);

    // Roster link removed.
    const roster = (await ownerApi('GET', `/v1/products/${prod.id}/teams`)).body as { data: unknown[] };
    expect(roster.data).toHaveLength(0);

    // Triage item teamId cleared, version bumped, history recorded, and HIDDEN from unrelated leadB (teamDetached).
    const itemAfter = (await assigneeApi('GET', `/v1/work-items/${item.id}`)).body as { teamId: string | null; version: number };
    expect(itemAfter.teamId).toBeNull();
    expect(itemAfter.version).toBe(itemVerBefore + 1);
    expect((await leadBApi('GET', `/v1/work-items/${item.id}`)).status).toBe(404);
    expect((await leadBApi('GET', `/v1/requests/${workReq.id}`)).status).toBe(404);

    // Finished request & step team references cleared while records remain readable to owner/reporter.
    const reqAfter = (await assigneeApi('GET', `/v1/requests/${workReq.id}`)).body as { destinationTeamId: string | null };
    expect(reqAfter.destinationTeamId).toBeNull();
    const svcAfter = (await ownerApi('GET', `/v1/requests/${svcReq.id}`)).body as { steps: Array<{ teamId: string | null }> };
    expect(svcAfter.steps[0]!.teamId).toBeNull();

    // Unowned step (no approver, no team) refuses unrelated team leadB (403) and allows org admin (200).
    const unownedRes = await assigneeApi('POST', '/v1/requests', {
      serviceId: 'time_off', title: 'Unowned step', description: '',
      projectId: null, destinationTeamId: null, priority: 'medium', answers: {},
    });
    expect(unownedRes.status).toBe(201);
    const unowned = unownedRes.body as { id: string; steps: Array<{ id: string }> };
    const deniedLeadB = await leadBApi('POST', `/v1/requests/${unowned.id}/decisions`, {
      stepId: unowned.steps[0]!.id, expectedVersion: 1, decision: 'approve', reason: 'Nope',
    });
    expect(deniedLeadB.status).toBe(403);
    expect((deniedLeadB.body as { error: { code: string } }).error.code).toBe('permission_denied');
    expect((await ownerApi('POST', `/v1/requests/${unowned.id}/decisions`, {
      stepId: unowned.steps[0]!.id, expectedVersion: 1, decision: 'approve', reason: 'Admin ok',
    })).status).toBe(200);

    // Reassigning the detached triage item to teamB clears teamDetached.
    expect((await ownerApi('PATCH', `/v1/work-items/${item.id}`, {
      expectedVersion: itemAfter.version, changes: { teamId: teamB.id },
    })).status).toBe(200);
    expect((await leadBApi('GET', `/v1/work-items/${item.id}`)).status).toBe(200);
  });
});
