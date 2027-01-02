import { useCallback, useEffect, useState } from 'react';
import { randomUuid } from '../../../lib/randomUuid';
import type { PhoneTaskGrouping } from '../PhoneTaskList';

export type WorkViewType = 'table' | 'board' | 'list' | 'calendar' | 'timeline';

/** One tab of My work. Like a Notion view, each keeps its own layout, project and grouping. */
export interface WorkView {
  id: string;
  name: string;
  type: WorkViewType;
  /** Only this project's work; null for every project. */
  projectId: string | null;
  /** Sections of a table or list. */
  group: PhoneTaskGrouping;
  /** Which date a calendar places work on; a team's publish date falls back to the due date. */
  dateField?: 'due' | 'publish';
}

export const VIEW_TYPE_NAME: Record<WorkViewType, string> = {
  table: 'Table',
  board: 'Board',
  list: 'List',
  calendar: 'Calendar',
  timeline: 'Timeline',
};

export const DEFAULT_VIEWS: WorkView[] = [
  { id: 'table', name: 'Table', type: 'table', projectId: null, group: 'due' },
  { id: 'board', name: 'Board', type: 'board', projectId: null, group: 'status' },
  { id: 'calendar', name: 'Calendar', type: 'calendar', projectId: null, group: 'due' },
  { id: 'timeline', name: 'Timeline', type: 'timeline', projectId: null, group: 'project' },
];

/** A team's work starts grouped by status, the way the team moves it along. */
export const TEAM_DEFAULT_VIEWS: WorkView[] = [
  { id: 'table', name: 'Table', type: 'table', projectId: null, group: 'status' },
  { id: 'board', name: 'Board', type: 'board', projectId: null, group: 'status' },
  { id: 'calendar', name: 'Calendar', type: 'calendar', projectId: null, group: 'due', dateField: 'publish' },
  { id: 'timeline', name: 'Timeline', type: 'timeline', projectId: null, group: 'project' },
];

interface Saved {
  views: WorkView[];
  current: string;
}

const TYPES = Object.keys(VIEW_TYPE_NAME) as WorkViewType[];
const GROUPS: PhoneTaskGrouping[] = ['due', 'status', 'project', 'assignee'];

const isView = (v: unknown): v is WorkView => {
  const view = v as WorkView;
  return (
    !!view &&
    typeof view.id === 'string' &&
    typeof view.name === 'string' &&
    TYPES.includes(view.type) &&
    (view.projectId === null || typeof view.projectId === 'string') &&
    GROUPS.includes(view.group) &&
    (view.dateField === undefined || view.dateField === 'due' || view.dateField === 'publish')
  );
};

const read = (key: string, defaults: WorkView[]): Saved => {
  const fallback = { views: defaults, current: defaults[0].id };
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? 'null') as Saved | null;
    const views = Array.isArray(raw?.views) ? raw.views.filter(isView) : [];
    if (views.length === 0) return fallback;
    return { views, current: views.some((v) => v.id === raw?.current) ? raw!.current : views[0].id };
  } catch {
    return fallback;
  }
};

/** The viewer's My work tabs, kept on this device. */
export const useMyWorkViews = (userId: string) => useWorkViews(`achilles.myWork.views.${userId}`, DEFAULT_VIEWS);

/** The viewer's tabs for one team's work, kept on this device. */
export const useTeamWorkViews = (userId: string, teamId: string) =>
  useWorkViews(`achilles.teamWork.views.${userId}.${teamId}`, TEAM_DEFAULT_VIEWS);

/** A set of view tabs saved under one key; the defaults are only read when nothing is saved. */
export function useWorkViews(key: string, defaults: WorkView[]) {
  const [saved, setSaved] = useState<Saved>(() => read(key, defaults));
  // The defaults are module constants, so the key alone says when to read again.
  useEffect(() => setSaved(read(key, defaults)), [key]);

  const write = useCallback(
    (next: (prev: Saved) => Saved) =>
      setSaved((prev) => {
        const value = next(prev);
        try {
          localStorage.setItem(key, JSON.stringify(value));
        } catch {
          // Private mode: the views last for this visit only.
        }
        return value;
      }),
    [key]
  );

  const current = saved.views.find((v) => v.id === saved.current) ?? saved.views[0];
  const select = (id: string) => write((prev) => ({ ...prev, current: id }));
  const update = (id: string, patch: Partial<Omit<WorkView, 'id'>>) =>
    write((prev) => ({ ...prev, views: prev.views.map((v) => (v.id === id ? { ...v, ...patch } : v)) }));

  /** A new view of this type, opened at once; the name follows the type ("Board 2"). */
  const add = (type: WorkViewType) => {
    const id = randomUuid();
    write((prev) => {
      const base = VIEW_TYPE_NAME[type];
      const taken = new Set(prev.views.map((v) => v.name));
      let name = base;
      for (let n = 2; taken.has(name); n += 1) name = `${base} ${n}`;
      const view: WorkView = { id, name, type, projectId: null, group: type === 'board' ? 'status' : type === 'timeline' ? 'project' : defaults[0].group, ...(type === 'calendar' && defaults.some((d) => d.dateField) ? { dateField: 'publish' as const } : {}) };
      return { views: [...prev.views, view], current: id };
    });
    return id;
  };
  const duplicate = (id: string) =>
    write((prev) => {
      const at = prev.views.findIndex((v) => v.id === id);
      if (at < 0) return prev;
      const taken = new Set(prev.views.map((v) => v.name));
      let name = `${prev.views[at].name} copy`;
      for (let n = 2; taken.has(name); n += 1) name = `${prev.views[at].name} copy ${n}`;
      const copy = { ...prev.views[at], id: randomUuid(), name };
      return { views: [...prev.views.slice(0, at + 1), copy, ...prev.views.slice(at + 1)], current: copy.id };
    });
  /** Removes a view, never the last one, and returns what puts it back. */
  const remove = (id: string) => {
    const at = saved.views.findIndex((v) => v.id === id);
    if (at < 0 || saved.views.length === 1) return () => {};
    const removed = saved.views[at];
    write((prev) => {
      const views = prev.views.filter((v) => v.id !== id);
      if (views.length === 0) return prev;
      return { views, current: prev.current === id ? views[Math.max(0, at - 1)].id : prev.current };
    });
    return () =>
      write((now) => ({ views: [...now.views.slice(0, at), removed, ...now.views.slice(at)], current: removed.id }));
  };

  return { views: saved.views, current, select, update, add, duplicate, remove };
}
