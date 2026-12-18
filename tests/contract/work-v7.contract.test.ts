import { expect, setDefaultTimeout, test } from 'bun:test';
import openapi from '../../apps/web/src/api/openapi.json';
import { describeContract, expectErrorEnvelope } from './harness.ts';
import { json, orgWithRoles, person, createTeam } from './org-fixtures.ts';
import { workApi, newItem, newProduct, newProject, type WorkRow } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

describeContract('tasks', (target) => {
  test('OpenAPI publishes the work resources', () => {
    expect(Object.keys(openapi.paths)).toEqual(expect.arrayContaining([
      '/v1/work-items', '/v1/projects', '/v1/products', '/v1/projects/{projectId}/teams',
      '/v1/products/{productId}/teams', '/v1/work-requests',
    ]));
  });

  test('unscoped creation is replay safe and isolates tenants',async()=>{
    const {member,guest}=await orgWithRoles(target());
    const client=workApi(target(),member);
    const key=Bun.randomUUIDv7();
    const input=newItem(member.userId);
    const result=await json<WorkRow>(await client('POST','/work-items',input,key),201);
    expect(result).toMatchObject({version:1,projectId:null,category:'todo'});
    expect(result.key).toMatch(/^WRK-\d+$/);
    expect(await json(await client('POST','/work-items',input,key),201)).toEqual(result);
    await expectErrorEnvelope(await client('POST','/work-items',{...input,title:'Other'},key),'conflict');
    const outsider=await person(target(),'owner');
    await expectErrorEnvelope(await workApi(target(),outsider)('GET','/work-items/'+result.id),'not_found');
    await expectErrorEnvelope(await workApi(target(),guest)('GET','/work-items/'+result.id),'not_found');
    await expectErrorEnvelope(await client('PATCH','/work-items/'+result.id,{expectedVersion:7,changes:{title:'stale'}}),'conflict');
  });

  test('three levels, no cycles, stable keys and no partial reparent',async()=>{
    const actor=await person(target(),'owner');
    const client=workApi(target(),actor);
    const row=newItem(actor.userId);
    const top=await json<WorkRow>(await client('POST','/work-items',row),201);
    const child=await json<WorkRow>(await client('POST','/work-items',{...row,parentId:top.id}),201);
    const leaf=await json<WorkRow>(await client('POST','/work-items',{...row,parentId:child.id}),201);
    await expectErrorEnvelope(await client('POST','/work-items',{...row,parentId:leaf.id}),'conflict');
    await expectErrorEnvelope(await client('POST','/work-items/'+top.id+'/reparent',{expectedVersion:1,parentId:leaf.id}),'conflict');
    const project=await json<WorkRow>(await client('POST','/projects',newProject(actor.userId)),201);
    const move={expectedVersion:1,projectId:project.id,teamId:null};
    await expectErrorEnvelope(await client('POST','/work-items/'+top.id+'/move',move),'conflict');
    const other=await json<WorkRow>(await client('POST','/work-items',row),201);
    const moved=await json<WorkRow>(await client('POST','/work-items/'+other.id+'/move',move),200);
    expect(moved).toMatchObject({key:other.key,projectId:project.id,version:2});
  });

  test('a shared team never grants project access and unlink preserves work',async()=>{
    const {owner,admin,member}=await orgWithRoles(target());
    const client=workApi(target(),owner);
    const team=await createTeam(target(),owner,{leadId:member.userId,memberIds:[member.userId]});
    const project=await json<WorkRow>(await client('POST','/projects',newProject(owner.userId)),201);
    const product=await json<WorkRow>(await client('POST','/products',newProduct(owner.userId)),201);
    const path='/projects/'+project.id+'/teams';
    const link={teamId:team.id,responsibility:'Launch',contactId:member.userId,participants:[{userId:member.userId,roleLabel:'Reviewer'}]};
    await json(await client('POST',path,link),201);
    await json(await client('POST','/products/'+product.id+'/teams',{...link,responsibility:'Product'}),201);
    await expectErrorEnvelope(await client('POST',path,link),'conflict');
    for(const user of [admin,member])await expectErrorEnvelope(await workApi(target(),user)('GET',path),'not_found');
    const item=await json<WorkRow>(await client('POST','/work-items',{...newItem(owner.userId),projectId:project.id,teamId:team.id}),201);
    expect((await client('DELETE',path+'/'+team.id+'?expectedVersion=1')).status).toBe(204);
    expect(await json(await client('GET','/work-items/'+item.id),200)).toMatchObject({teamId:team.id});
    const remaining=await json<{data:unknown[]}>(await client('GET','/products/'+product.id+'/teams'),200);
    expect(remaining.data).toHaveLength(1);
  });
});
