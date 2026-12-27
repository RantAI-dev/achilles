import type { ContextKey } from '../workTeams/contract';

/** The module that owns a linked resource (C06 ResourceRef). */
export type ResourceModule = 'chat' | 'meetings' | 'workspace' | 'mail' | 'base';

/**
 * A fixed-enum reference to another module's resource. No free-form URL or copied content is stored;
 * the source module resolves it under the active user's permissions.
 */
export interface ResourceRef {
  sourceModule: ResourceModule;
  resourceType: string;
  resourceId: string;
  partType?: string | null;
  partId?: string | null;
  revisionId?: string | null;
}

export interface ItemResourceLink {
  id: string;
  itemId: string;
  relation: 'origin' | 'reference';
  source: ResourceRef;
  createdAt: string;
  addedByName?: string;
}

export interface ContextDocLink {
  id: string;
  context: ContextKey;
  assetId: string;
  pinned: boolean;
  createdAt: string;
}

export type CalendarSourceKind = 'product' | 'project' | 'item';

/** One opted-in Work calendar layer. The personal calendar starts with none. */
export interface CalendarSubscription {
  kind: CalendarSourceKind;
  id: string;
}

/** A real Calendar event created by Schedule time for one Work item. */
export interface WorkTimeBlock {
  id: string;
  itemId: string;
  eventId: string;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  title: string;
  createdAt: string;
}

export type DashboardScope = 'all' | 'open';
export type DashboardGroupBy = 'status' | 'team' | 'project';

/** A saved read-only Base dashboard definition for one Work context. */
export interface WorkDashboardView {
  id: string;
  context: ContextKey;
  name: string;
  scope: DashboardScope;
  groupBy: DashboardGroupBy;
  createdAt: string;
}

export interface ConnectedWorkState {
  itemLinks: ItemResourceLink[];
  contextDocLinks: ContextDocLink[];
  calendarSubscriptions: CalendarSubscription[];
  timeBlocks: WorkTimeBlock[];
  dashboardViews: WorkDashboardView[];
}

export type CalendarMarkerKind = 'deadline' | 'publication' | 'meeting';

export interface WorkCalendarMarker {
  /** Stable key: same item and marker kind dedupe across product/project/item layers. */
  key: string;
  markerKind: CalendarMarkerKind;
  dateOn: string;
  title: string;
  subtitle: string;
  itemId?: string;
  meetingId?: string;
  sourceId: string;
}

export interface WorkCalendarEntry {
  key: string;
  type: 'Deadline' | 'Publication' | 'Meeting';
  dateOn: string;
  title: string;
  subtitle: string;
  itemId?: string;
  meetingId?: string;
}

export interface VisibleResource {
  ref: ResourceRef;
  title: string;
  subtitle: string;
  moduleLabel: string;
  kindLabel: string;
  assetKind?: string;
}

export type OpResult<T = undefined> =
  | { ok: true; state: ConnectedWorkState; id?: string; value?: T }
  | { ok: false; state: ConnectedWorkState; error: string };
