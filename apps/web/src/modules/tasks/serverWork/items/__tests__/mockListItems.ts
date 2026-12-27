import type { Schemas } from './mockFixtures';
import type { WorkDetail } from './mockFixtures';

export interface ListItemsDeps {
  details: Map<string, WorkDetail>;
  rankOrder?: string[];
  summaryOf: (row: WorkDetail) => Schemas['WorkItemSummary'] & { facets: unknown };
  syncRelations: () => void;
  pageSize?: number;
  json: (body: unknown, status?: number) => Response;
}

export function listMockItems(query: URLSearchParams, d: ListItemsDeps): Response {
    d.syncRelations();
    let rows = [...d.details.values()].map(d.summaryOf);
    const getAll = (name: string) => query.getAll(name).filter(Boolean);
    const archive = query.get('archive') ?? 'exclude';
    if (archive === 'exclude') rows = rows.filter((row) => !row.isArchived);
    if (archive === 'only') rows = rows.filter((row) => row.isArchived);
    const q = (query.get('q') ?? '').trim().toLowerCase();
    if (q) {
      rows = rows.filter((row) => {
        const detail = d.details.get(row.id)!;
        return `${row.key} ${row.title} ${detail.description} ${row.labels.join(' ')}`.toLowerCase().includes(q);
      });
    }
    for (const projectId of getAll('projectId')) rows = rows.filter((row) => row.projectId === projectId);
    if (query.get('isUnassignedToProject') === 'true') rows = rows.filter((row) => row.projectId === null);
    const productIds = getAll('productId');
    if (productIds.length > 0) {
      rows = rows.filter((row) => {
        const detail = d.details.get(row.id)!;
        return productIds.some((id) => detail.productContributions.some((c) => c.productId === id));
      });
    }
    for (const teamId of getAll('teamId')) rows = rows.filter((row) => row.teamId === teamId);
    if (query.get('isUnassignedToTeam') === 'true') rows = rows.filter((row) => row.teamId === null);
    const assigneeIds = getAll('assigneeId');
    if (query.get('isUnassigned') === 'true' && assigneeIds.length > 0) {
      return d.json({ error: { code: 'invalid_request', message: 'Cannot combine isUnassigned and assigneeId.', requestId: 'req-test' } }, 400);
    }
    if (query.get('isUnassigned') === 'true') rows = rows.filter((row) => !row.assigneeId);
    if (query.get('isUnassigned') === 'false') rows = rows.filter((row) => Boolean(row.assigneeId));
    for (const assigneeId of assigneeIds) rows = rows.filter((row) => row.assigneeId === assigneeId);
    for (const typeKey of getAll('typeKey')) rows = rows.filter((row) => row.typeKey === typeKey);
    const categories = getAll('category');
    if (categories.length > 0) rows = rows.filter((row) => categories.includes(row.category));
    for (const priority of getAll('priority')) rows = rows.filter((row) => row.priority === priority);
    for (const label of getAll('label')) rows = rows.filter((row) => row.labels.includes(label));
    const dueFrom = query.get('dueFromOn');
    const dueTo = query.get('dueToOn');
    if (dueFrom) rows = rows.filter((row) => row.dueOn !== null && row.dueOn! >= dueFrom);
    if (dueTo) rows = rows.filter((row) => row.dueOn !== null && row.dueOn! <= dueTo);
    if (query.get('isBlocked') === 'true') rows = rows.filter((row) => row.isBlocked);
    if (query.get('isBlocked') === 'false') rows = rows.filter((row) => !row.isBlocked);
    const sort = query.get('sort') ?? 'dueOn';
    const desc = sort.startsWith('-');
    const field = desc ? sort.slice(1) : sort;
    const priorityRank: Record<string, number> = { low: 1, medium: 2, high: 3, urgent: 4 };
    const keyOf = (row: Schemas['WorkItemSummary']): string | number => {
      if (field === 'rank') {
        const idx = d.rankOrder ? d.rankOrder.indexOf(row.id) : -1;
        return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
      }
      if (field === 'priority') return priorityRank[row.priority] ?? 0;
      if (field === 'title') return row.title.toLowerCase();
      if (field === 'key') return row.key;
      if (field === 'updatedAt') return row.updatedAt;
      if (field === 'dueOn') return row.dueOn ?? '9999-12-31';
      return row.id;
    };
    rows.sort((a, b) => {
      const ka = keyOf(a);
      const kb = keyOf(b);
      if (ka !== kb) return (ka < kb ? -1 : 1) * (desc ? -1 : 1);
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    const limit = d.pageSize ?? Math.min(Number(query.get('limit') ?? 50), 100);
    const offset = Number(query.get('cursor') ?? '0') || 0;
    const page = rows.slice(offset, offset + limit);
    const nextCursor = offset + limit < rows.length ? String(offset + limit) : null;
    return d.json({ data: page, nextCursor });
}
