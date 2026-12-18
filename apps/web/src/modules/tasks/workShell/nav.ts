import type { TasksFilter } from '../../../store/types';
import type { WorkDestination } from '../workSurface';
import type { ContextKey, TeamPage } from '../workTeams/contract';

export type WorkView =
  | { kind: 'my'; bucket: TasksFilter }
  | { kind: 'all' }
  | { kind: 'portfolio'; tab?: string }
  | { kind: 'product'; id: string; tab?: string }
  | { kind: 'project'; id: string; tab?: string; classic?: boolean }
  | { kind: 'teams' }
  | { kind: 'release'; id: string }
  | { kind: 'legacy'; scope: 'triage' | 'reported' };

export interface WorkNavState {
  teamPage?: TeamPage;
  view: WorkView;
  itemId: string | null;
}

export interface ParsedWorkLocation {
  view: WorkView | null;
  itemId: string | null;
  teamPage: TeamPage;
  explicitView: boolean;
}

const BUCKETS: readonly TasksFilter[] = ['all', 'today', 'upcoming', 'overdue', 'completed'];

function decode(value: string | null): string {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

function bucketOf(value: string | null): TasksFilter | null {
  return BUCKETS.includes(value as TasksFilter) ? (value as TasksFilter) : null;
}

function teamTab(value: string | null): 'work' | 'members' | 'contexts' | 'intake' | 'calendar' {
  if (value === 'members' || value === 'contexts' || value === 'intake' || value === 'calendar') return value;
  return 'work';
}

function contextKey(value: string | null): ContextKey | null {
  if (!value) return null;
  if (value.startsWith('project:') || value.startsWith('product:')) return value as ContextKey;
  return null;
}

/** Parses `/tasks`, the proposed subpaths and the query routes the Work shell owns under `/tasks`. */
export function parseWorkLocation(pathname: string, search: string): ParsedWorkLocation {
  const segments = pathname
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean)
    .map((part) => decode(part));
  const isWork = segments[0]?.toLowerCase() === 'tasks';
  const rest = isWork ? segments.slice(1) : [];
  const restKey = rest.map((part) => part.toLowerCase());
  const params = new URLSearchParams(search);
  const itemId = params.get('item') ? decode(params.get('item')) : null;
  let view: WorkView | null = null;
  let teamPage: TeamPage = null;

  const [head] = restKey;
  const first = rest[1];
  const second = rest[2];
  if (head === 'all') {
    view = { kind: 'all' };
  } else if (head === 'portfolio') {
    view = { kind: 'portfolio' };
  } else if (head === 'my') {
    view = { kind: 'my', bucket: bucketOf(restKey[1] ?? null) ?? 'today' };
  } else if (head === 'products' && first) {
    view = { kind: 'product', id: first, tab: second?.toLowerCase() || undefined };
  } else if (head === 'projects' && first) {
    view = { kind: 'project', id: first, tab: second?.toLowerCase() || undefined };
  } else if (head === 'teams' && first) {
    view = { kind: 'teams' };
    teamPage = { kind: 'team', teamId: first, tab: teamTab(second?.toLowerCase() ?? null) };
  } else if (head === 'roster' && first) {
    const context = contextKey(first);
    if (context) {
      view = { kind: 'teams' };
      teamPage = { kind: 'roster', context };
    }
  } else if ((head === 'items' || head === 'item') && first) {
    // The proposed `/tasks/items/{id}` route; the shell URL itself uses `?item=`.
    if (!itemId) return { view: null, itemId: first, teamPage: null, explicitView: false };
  } else if (head === 'releases' && first) {
    view = { kind: 'release', id: first };
  }

  if (!isWork) return { view: null, itemId: null, teamPage: null, explicitView: false };

  if (!view) {
    const productId = decode(params.get('product'));
    const projectId = decode(params.get('project'));
    const teamId = decode(params.get('team'));
    const roster = contextKey(decode(params.get('roster')));
    const releaseId = decode(params.get('release'));
    const my = bucketOf(params.get('my'));
    const mode = (params.get('view') ?? '').toLowerCase() || null;
    const tab = (params.get('tab') ?? '').toLowerCase() || undefined;
    if (productId) {
      view = { kind: 'product', id: productId, tab };
    } else if (projectId) {
      view = {
        kind: 'project',
        id: projectId,
        tab,
        classic: params.get('classic') === '1' ? true : undefined,
      };
    } else if (teamId) {
      view = { kind: 'teams' };
      teamPage = { kind: 'team', teamId, ...(params.get('open') === '1' ? { openOnly: true } : {}), tab: teamTab((params.get('tab') ?? '').toLowerCase() || null) };
    } else if (roster) {
      view = { kind: 'teams' };
      teamPage = { kind: 'roster', context: roster };
    } else if (releaseId) {
      view = { kind: 'release', id: releaseId };
    } else if (mode === 'all' || mode === 'portfolio') {
      view = mode === 'all' ? { kind: 'all' } : { kind: 'portfolio', tab };
    } else if (mode === 'teams') {
      view = { kind: 'teams' };
    } else if (mode === 'triage' || mode === 'reported') {
      view = { kind: 'legacy', scope: mode };
    } else if (my) {
      view = { kind: 'my', bucket: my };
    }
  }

  return { view, itemId, teamPage, explicitView: view !== null };
}

/** Builds the URL for one Work state. Item detail keeps the `/tasks?item=<id>` deep-link shape. */
export function buildWorkUrl(state: WorkNavState, teamPage: TeamPage = null): string {
  if (state.itemId) return `/tasks?item=${encodeURIComponent(state.itemId)}`;
  const view = state.view;
  switch (view.kind) {
    case 'my':
      return view.bucket === 'today' ? '/tasks' : `/tasks?my=${view.bucket}`;
    case 'all':
      return '/tasks?view=all';
    case 'portfolio':
      return view.tab ? `/tasks?view=portfolio&tab=${encodeURIComponent(view.tab)}` : '/tasks?view=portfolio';
    case 'product':
      return `/tasks?product=${encodeURIComponent(view.id)}${view.tab ? `&tab=${encodeURIComponent(view.tab)}` : ''}`;
    case 'project':
      return `/tasks?project=${encodeURIComponent(view.id)}${view.tab ? `&tab=${encodeURIComponent(view.tab)}` : ''}${
        view.classic ? '&classic=1' : ''
      }`;
    case 'release':
      return `/tasks?release=${encodeURIComponent(view.id)}`;
    case 'legacy':
      return `/tasks?view=${view.scope}`;
    case 'teams': {
      if (teamPage?.kind === 'team') {
        return `/tasks?team=${encodeURIComponent(teamPage.teamId)}&tab=${teamPage.tab}${teamPage.openOnly ? '&open=1' : ''}`;
      }
      if (teamPage?.kind === 'roster') {
        return `/tasks?roster=${encodeURIComponent(teamPage.context)}`;
      }
      return '/tasks?view=teams';
    }
  }
}

/** Maps one shell destination to the Work state it opens. Item opens stay over the current view. */
export function destinationToState(current: WorkNavState, destination: WorkDestination): WorkNavState {
  switch (destination.kind) {
    case 'all':
      return { view: { kind: 'all' }, itemId: null };
    case 'portfolio':
      return { view: { kind: 'portfolio' }, itemId: null };
    case 'product':
      return { view: { kind: 'product', id: destination.id, tab: destination.tab }, itemId: null };
    case 'project':
      return { view: { kind: 'project', id: destination.id, tab: destination.tab }, itemId: null };
    case 'item':
      return { ...current, itemId: destination.id };
    case 'requests':
      return current;
    case 'docs':
    case 'calendar':
    case 'dashboard':
    case 'teams': {
      const [kind, id] = destination.context.split(':') as ['project' | 'product', string];
      const tab = destination.kind;
      if (kind === 'project') {
        return { view: { kind: 'project', id, tab }, itemId: null };
      }
      return { view: { kind: 'product', id, tab }, itemId: null };
    }
  }
}
