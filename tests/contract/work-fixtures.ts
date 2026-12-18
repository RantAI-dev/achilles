import { SQL } from 'bun';
import type { ContractTarget } from './harness.ts';

let db: SQL | undefined;
function sql(): SQL {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is unset.');
  db ??= new SQL(url);
  return db;
}

export function workFixtures(target: () => ContractTarget) {
  async function demo(orgId: string) {
    if (target().name === 'server') return null;
    const { contractWork } = await import('../../apps/web/src/demo/transport.ts');
    const state = contractWork(orgId);
    if (!state) throw new Error('Create a Work resource before seeding its related data.');
    return state;
  }

  async function seedTask(
    orgId: string,
    actorId: string,
    opts: { key: string; title: string; category?: string; projectId?: string | null },
  ) {
    const state = await demo(orgId);
    if (state) {
      const item = state.createItem(opts.title, actorId, actorId, opts.projectId ?? null, null);
      item.key = opts.key;
      item.category = opts.category ?? 'todo';
      return item.id;
    }
    const id = Bun.randomUUIDv7();
    await sql().begin(async (tx) => {
      await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
      await tx.unsafe(
        `INSERT INTO tasks(id, org_id, key, title, type_key, category, priority, project_id, assignee_id, reporter_id)
         VALUES($1, $2, $3, $4, 'task', $5, 'medium', $6, $7, $7)`,
        [id, orgId, opts.key, opts.title, opts.category ?? 'todo', opts.projectId ?? null, actorId],
      );
    });
    return id;
  }

  async function linkWorkProduct(orgId: string, itemId: string, productId: string) {
    const state = await demo(orgId);
    if (state) {
      const item = state.items.get(itemId)!;
      item.productIds = [...new Set([...item.productIds, productId])];
      return;
    }
    await sql().begin(async (tx) => {
      await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
      await tx.unsafe(
        'INSERT INTO work_products(id, org_id, item_id, product_id) VALUES($1, $2, $3, $4)',
        [Bun.randomUUIDv7(), orgId, itemId, productId],
      );
    });
  }

  async function unlinkWorkProduct(orgId: string, itemId: string, productId: string) {
    const state = await demo(orgId);
    if (state) {
      const item = state.items.get(itemId)!;
      item.productIds = item.productIds.filter(id => id !== productId);
      return;
    }
    await sql().begin(async (tx) => {
      await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
      await tx.unsafe('DELETE FROM work_products WHERE org_id=$1 AND item_id=$2 AND product_id=$3', [
        orgId,
        itemId,
        productId,
      ]);
    });
  }

  async function linkWorkFeature(orgId: string, itemId: string, featureId: string) {
    const state = await demo(orgId);
    if (state) {
      const item = state.items.get(itemId)!;
      item.featureIds = [...new Set([...item.featureIds, featureId])];
      return;
    }
    await sql().begin(async (tx) => {
      await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
      await tx.unsafe(
        'INSERT INTO work_features(id, org_id, item_id, feature_id) VALUES($1, $2, $3, $4)',
        [Bun.randomUUIDv7(), orgId, itemId, featureId],
      );
    });
  }

  async function unlinkWorkFeature(orgId: string, itemId: string, featureId: string) {
    const state = await demo(orgId);
    if (state) {
      const item = state.items.get(itemId)!;
      item.featureIds = item.featureIds.filter(id => id !== featureId);
      return;
    }
    await sql().begin(async (tx) => {
      await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
      await tx.unsafe('DELETE FROM work_features WHERE org_id=$1 AND item_id=$2 AND feature_id=$3', [
        orgId,
        itemId,
        featureId,
      ]);
    });
  }

  async function mutateTask(orgId: string, itemId: string, change: { title?: string; category?: string }) {
    const state = await demo(orgId);
    if (state) {
      const item = state.items.get(itemId)!;
      Object.assign(item, change);
      item.version++;
      return;
    }
    await sql().begin(async (tx) => {
      await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
      if (change.title !== undefined && change.category !== undefined) {
        await tx.unsafe(
          'UPDATE tasks SET title=$3, category=$4, version=version+1, updated_at=now() WHERE org_id=$1 AND id=$2',
          [orgId, itemId, change.title, change.category],
        );
      } else if (change.title !== undefined) {
        await tx.unsafe(
          'UPDATE tasks SET title=$3, version=version+1, updated_at=now() WHERE org_id=$1 AND id=$2',
          [orgId, itemId, change.title],
        );
      } else if (change.category !== undefined) {
        await tx.unsafe(
          'UPDATE tasks SET category=$3, version=version+1, updated_at=now() WHERE org_id=$1 AND id=$2',
          [orgId, itemId, change.category],
        );
      }
    });
  }

  async function closeProject(orgId: string, projectId: string) {
    const state = await demo(orgId);
    if (state) {
      const row = state.projects.get(projectId)!;
      row.state = 'closed';
      row.version++;
      return;
    }
    await sql().begin(async (tx) => {
      await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
      await tx.unsafe("UPDATE task_projects SET state='closed', version=version+1, updated_at=now() WHERE org_id=$1 AND id=$2", [
        orgId,
        projectId,
      ]);
    });
  }


  async function setBudgetAccess(orgId: string, projectId: string, userId: string, grant: 'read' | 'manage') {
    const state = await demo(orgId);
    if (state) {
      const grants = state.budgetGrants.get(projectId) ?? new Map();
      grants.set(userId, grant);
      state.budgetGrants.set(projectId, grants);
      return;
    }
    await sql().begin(async tx => {
      await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
      await tx.unsafe(
        'INSERT INTO project_budget_access(id,org_id,project_id,user_id,can_manage) VALUES($1,$2,$3,$4,$5) ' +
          'ON CONFLICT (org_id,project_id,user_id) DO UPDATE SET can_manage=EXCLUDED.can_manage',
        [Bun.randomUUIDv7(), orgId, projectId, userId, grant === 'manage'],
      );
    });
  }

  async function taskRowsForOrg(orgId: string) {
    const state = await demo(orgId);
    if (state) return [...state.items.values()].map(row => ({ id: row.id, key: row.key, reporter_id: row.reporterId }));
    return sql().begin(async tx => {
      await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
      return tx.unsafe('SELECT id::text, key, reporter_id::text FROM tasks WHERE org_id=$1 ORDER BY id', [orgId]);
    });
  }

  async function markTaskDone(orgId: string, taskId: string, dueOn?: string) {
    const state = await demo(orgId);
    if (state) {
      const row = state.items.get(taskId)!;
      if (dueOn) row.dueOn = dueOn;
      else row.category = 'done';
      return;
    }
    await sql().begin(async tx => {
      await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
      if (dueOn) await tx.unsafe('UPDATE tasks SET due_on=$3::date WHERE org_id=$1 AND id=$2', [orgId, taskId, dueOn]);
      else await tx.unsafe("UPDATE tasks SET category='done' WHERE org_id=$1 AND id=$2", [orgId, taskId]);
    });
  }

  // Simulate loss of the final Work transaction after Calendar committed the event.
  async function loseTimeBlockFinalization(orgId: string, actorId: string, key: string) {
    await sql().begin(async tx => {
      await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
      const args = [orgId, actorId, key];
      const deleted = await tx.unsafe(
        'DELETE FROM work_command_receipts WHERE org_id=$1 AND actor_id=$2 AND request_key=$3 RETURNING id', args);
      const updated = await tx.unsafe(
        "UPDATE work_time_blocks SET status='pending' WHERE org_id=$1 AND organizer_id=$2 AND operation_key=$3 RETURNING id", args);
      if (deleted.length !== 1 || updated.length !== 1) throw new Error('Missing block or receipt');
    });
  }

  return { loseTimeBlockFinalization, seedTask, linkWorkFeature, unlinkWorkFeature, linkWorkProduct, unlinkWorkProduct,
    mutateTask, closeProject, setBudgetAccess, taskRowsForOrg, markTaskDone };
}
