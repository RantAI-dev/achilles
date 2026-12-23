import { expect, test } from 'bun:test';
import type { Transport, TransportRequest } from '../../../../http';
import {
  createWorkContextsClient,
  type CreateContributor,
  type CreateTeamLink,
  type CreateWorkTeamRequest,
  type NewProduct,
  type NewProject,
  type PatchProduct,
  type PatchProject,
  type ReplaceProjectLinks,
  type UpdateContributor,
  type UpdateTeamLink,
  type UpdateTeamSettings,
} from '../index';

class RecordingTransport implements Transport {
  requests: TransportRequest[] = [];
  async request<T>(req: TransportRequest): Promise<T> {
    this.requests.push(req);
    return {} as T;
  }
}

test('client covers every work context and roster route with typed bodies, keys and signals', async () => {
  const transport = new RecordingTransport();
  const client = createWorkContextsClient(transport);
  const signal = new AbortController().signal;
  const project = { key: 'Q4L', name: 'Q4', description: '', color: '#000', visibility: 'company', leadId: 'u1', memberIds: [] } as NewProject;
  const product = { name: 'P', vision: '', audience: '', visibility: 'company', ownerId: 'u1', memberIds: [] } as NewProduct;
  const links = { expectedVersion: 1, links: [{ productId: 'p1', mode: 'all', itemIds: [] }] } as ReplaceProjectLinks;
  const patchProject = { expectedVersion: 1, changes: { name: 'Renamed project' } } as PatchProject;
  const patchProduct = { expectedVersion: 1, changes: { name: 'Renamed product' } } as PatchProduct;
  const link = { teamId: 't1', responsibility: 'Lead', contactId: 'u1', participants: [{ userId: 'u1', roleLabel: 'Lead' }] } as CreateTeamLink;
  const updateLink = { responsibility: 'Lead 2', contactId: 'u1', participants: [{ userId: 'u1', roleLabel: 'Lead' }], expectedVersion: 1 } as UpdateTeamLink;
  const contributor = { userId: 'u1', roleLabel: 'Reviewer' } as CreateContributor;
  const updateContributor = { roleLabel: 'Reviewer 2', expectedVersion: 1 } as UpdateContributor;
  const workTeam = { team: { name: 'Squad', handle: 'squad', leadId: 'u1', memberIds: ['u1'], autoSpace: false }, settings: { template: 'Custom', defaultView: 'Board' } } as CreateWorkTeamRequest;
  const updateSettingsBody = { template: 'Custom', defaultView: 'Board', expectedVersion: 1 } as UpdateTeamSettings;

  await client.listProjects({ limit: 2, cursor: 'abc' }, signal);
  await client.createProject(project, 'key-project', signal);
  await client.getProject('p/1', signal);
  await client.patchProject('p/1', patchProject, signal);
  await client.replaceProjectLinks('p1', links, signal);
  await client.listProjectProductLinks('p1', { limit: 2, cursor: 'link-cursor' }, signal);
  await client.listProducts({ limit: 3 }, signal);
  await client.createProduct(product, 'key-product', signal);
  await client.getProduct('pr/1', signal);
  await client.patchProduct('pr/1', patchProduct, signal);
  await client.listProjectTeams('p1', { source: 'workOnly', limit: 4, cursor: 'c1' }, signal);
  await client.linkProjectTeam('p1', link, 'key-link-project', signal);
  await client.updateProjectTeam('p1', 't1', updateLink, signal);
  await client.unlinkProjectTeam('p1', 't1', 2, signal);
  await client.listProductTeams('pr1', { source: 'linked' }, signal);
  await client.linkProductTeam('pr1', link, 'key-link-product', signal);
  await client.updateProductTeam('pr1', 't1', updateLink, signal);
  await client.unlinkProductTeam('pr1', 't1', 3, signal);
  await client.listProjectContributors('p1', { limit: 5 }, signal);
  await client.addProjectContributor('p1', contributor, 'key-contrib-project', signal);
  await client.updateProjectContributor('p1', 'u1', updateContributor, signal);
  await client.removeProjectContributor('p1', 'u1', 4, signal);
  await client.listProductContributors('pr1', { cursor: 'x' }, signal);
  await client.addProductContributor('pr1', contributor, 'key-contrib-product', signal);
  await client.updateProductContributor('pr1', 'u1', updateContributor, signal);
  await client.removeProductContributor('pr1', 'u1', 5, signal);
  await client.listWorkTeams({ mine: true, projectId: 'p1', productId: 'pr1', q: 'launch squad', limit: 6, cursor: 'n' }, signal);
  await client.createWorkTeam(workTeam, 'key-work-team', signal);
  await client.listTeamContexts('t1', { limit: 7 }, signal);
  await client.getTeamSettings('t1', signal);
  await client.updateTeamSettings('t1', updateSettingsBody, signal);
  await client.listPersonRoles('u/1', { limit: 8 }, signal);
  await client.pinWorkTeam('t1', signal);
  await client.unpinWorkTeam('t1', signal);

  const reqs = transport.requests;
  expect(reqs).toHaveLength(34);
  const [
    listProjects, createProject, getProject, patchProjectRequest, replaceLinks, listProjectProductLinks,
    listProducts, createProduct, getProduct, patchProductRequest,
    lpTeams, linkPTeam, updPTeam, delPTeam, lprTeams, linkPrTeam, updPrTeam, delPrTeam,
    lpContrib, addPContrib, updPContrib, delPContrib, lprContrib, addPrContrib, updPrContrib, delPrContrib,
    listWorkTeams, createWorkTeam, listTeamContexts, getSettings, updateSettingsRequest, listRoles, pin, unpin,
  ] = reqs;

  expect(listProjects).toMatchObject({ method: 'GET', path: '/v1/projects?limit=2&cursor=abc', signal });
  expect(createProject).toMatchObject({ method: 'POST', path: '/v1/projects', body: project, signal });
  expect(createProject.headers).toEqual({ 'Idempotency-Key': 'key-project' });
  expect(getProject).toMatchObject({ method: 'GET', path: '/v1/projects/p%2F1', signal });
  expect(patchProjectRequest).toMatchObject({
    method: 'PATCH',
    path: '/v1/projects/p%2F1',
    body: patchProject,
    signal,
  });
  expect(replaceLinks).toMatchObject({ method: 'PUT', path: '/v1/projects/p1/product-links', body: links, signal });
  expect(listProjectProductLinks).toMatchObject({
    method: 'GET',
    path: '/v1/projects/p1/product-links?limit=2&cursor=link-cursor',
    signal,
  });
  expect(listProducts).toMatchObject({ method: 'GET', path: '/v1/products?limit=3', signal });
  expect(createProduct).toMatchObject({ method: 'POST', path: '/v1/products', body: product, signal });
  expect(createProduct.headers).toEqual({ 'Idempotency-Key': 'key-product' });
  expect(getProduct).toMatchObject({ method: 'GET', path: '/v1/products/pr%2F1', signal });
  expect(patchProductRequest).toMatchObject({
    method: 'PATCH',
    path: '/v1/products/pr%2F1',
    body: patchProduct,
    signal,
  });
  expect(lpTeams).toMatchObject({ method: 'GET', path: '/v1/projects/p1/teams?source=workOnly&limit=4&cursor=c1', signal });
  expect(linkPTeam).toMatchObject({ method: 'POST', path: '/v1/projects/p1/teams', body: link, signal });
  expect(linkPTeam.headers).toEqual({ 'Idempotency-Key': 'key-link-project' });
  expect(updPTeam).toMatchObject({ method: 'PATCH', path: '/v1/projects/p1/teams/t1', body: updateLink, signal });
  expect(delPTeam).toMatchObject({ method: 'DELETE', path: '/v1/projects/p1/teams/t1?expectedVersion=2', signal });
  expect(lprTeams).toMatchObject({ method: 'GET', path: '/v1/products/pr1/teams?source=linked', signal });
  expect(linkPrTeam).toMatchObject({ method: 'POST', path: '/v1/products/pr1/teams', body: link, signal });
  expect(linkPrTeam.headers).toEqual({ 'Idempotency-Key': 'key-link-product' });
  expect(updPrTeam).toMatchObject({ method: 'PATCH', path: '/v1/products/pr1/teams/t1', body: updateLink, signal });
  expect(delPrTeam).toMatchObject({ method: 'DELETE', path: '/v1/products/pr1/teams/t1?expectedVersion=3', signal });
  expect(lpContrib).toMatchObject({ method: 'GET', path: '/v1/projects/p1/contributors?limit=5', signal });
  expect(addPContrib).toMatchObject({ method: 'POST', path: '/v1/projects/p1/contributors', body: contributor, signal });
  expect(addPContrib.headers).toEqual({ 'Idempotency-Key': 'key-contrib-project' });
  expect(updPContrib).toMatchObject({ method: 'PATCH', path: '/v1/projects/p1/contributors/u1', body: updateContributor, signal });
  expect(delPContrib).toMatchObject({ method: 'DELETE', path: '/v1/projects/p1/contributors/u1?expectedVersion=4', signal });
  expect(lprContrib).toMatchObject({ method: 'GET', path: '/v1/products/pr1/contributors?cursor=x', signal });
  expect(addPrContrib).toMatchObject({ method: 'POST', path: '/v1/products/pr1/contributors', body: contributor, signal });
  expect(addPrContrib.headers).toEqual({ 'Idempotency-Key': 'key-contrib-product' });
  expect(updPrContrib).toMatchObject({ method: 'PATCH', path: '/v1/products/pr1/contributors/u1', body: updateContributor, signal });
  expect(delPrContrib).toMatchObject({ method: 'DELETE', path: '/v1/products/pr1/contributors/u1?expectedVersion=5', signal });
  expect(listWorkTeams).toMatchObject({
    method: 'GET',
    path: '/v1/work-teams?mine=true&projectId=p1&productId=pr1&q=launch+squad&limit=6&cursor=n',
    signal,
  });
  expect(createWorkTeam).toMatchObject({ method: 'POST', path: '/v1/work-teams', body: workTeam, signal });
  expect(createWorkTeam.headers).toEqual({ 'Idempotency-Key': 'key-work-team' });
  expect(listTeamContexts).toMatchObject({ method: 'GET', path: '/v1/work-teams/t1/contexts?limit=7', signal });
  expect(getSettings).toMatchObject({ method: 'GET', path: '/v1/work-teams/t1/settings', signal });
  expect(updateSettingsRequest).toMatchObject({
    method: 'PATCH',
    path: '/v1/work-teams/t1/settings',
    body: updateSettingsBody,
    signal,
  });
  expect(listRoles).toMatchObject({ method: 'GET', path: '/v1/work-people/u%2F1/roles?limit=8', signal });
  expect(pin).toMatchObject({ method: 'PUT', path: '/v1/me/work-team-pins/t1', signal });
  expect(unpin).toMatchObject({ method: 'DELETE', path: '/v1/me/work-team-pins/t1', signal });
});
