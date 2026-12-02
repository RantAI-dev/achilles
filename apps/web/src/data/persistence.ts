import type { WorkspaceSnapshot } from './dataSource';
import type { SecondaryTimezoneId, TimezoneId } from '../lib/schedule';

export const PERSISTENCE_STORAGE_KEY = 'achilles:workspace:v1';
export const PERSISTENCE_SCHEMA_VERSION = 1;

export interface PersistedWorkspacePreferences {
  currentUserId: string;
  darkMode: boolean;
  primaryTimezone: TimezoneId;
  secondaryTimezone: SecondaryTimezoneId;
  calendarShowNonWorkingDays: boolean;
}

export interface PersistedWorkspaceState {
  version: number;
  savedAt: string;
  snapshot: WorkspaceSnapshot;
  preferences: PersistedWorkspacePreferences;
}

function isValidSnapshot(value: unknown): value is WorkspaceSnapshot {
  if (!value || typeof value !== 'object') return false;
  const s = value as Record<string, unknown>;
  return (
    Boolean(s.organization && typeof s.organization === 'object') &&
    Array.isArray(s.users) &&
    s.users.length > 0 &&
    Array.isArray(s.teams) &&
    Array.isArray(s.spaces) &&
    Array.isArray(s.channels) &&
    Array.isArray(s.calendarEvents) &&
    Array.isArray(s.meetingRooms) &&
    Array.isArray(s.tasks) &&
    Array.isArray(s.assets) &&
    typeof s.defaultUserId === 'string'
  );
}

export function loadPersistedWorkspace(): PersistedWorkspaceState | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(PERSISTENCE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspaceState>;
    if (
      parsed.version !== PERSISTENCE_SCHEMA_VERSION ||
      !isValidSnapshot(parsed.snapshot) ||
      !parsed.preferences ||
      typeof parsed.preferences !== 'object'
    ) {
      return null;
    }
    return parsed as PersistedWorkspaceState;
  } catch {
    return null;
  }
}

export function savePersistedWorkspace(
  snapshot: WorkspaceSnapshot,
  preferences: PersistedWorkspacePreferences
): boolean {
  if (typeof window === 'undefined' || !window.localStorage) return false;
  try {
    const payload: PersistedWorkspaceState = {
      version: PERSISTENCE_SCHEMA_VERSION,
      savedAt: new Date().toISOString(),
      snapshot,
      preferences,
    };
    window.localStorage.setItem(PERSISTENCE_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function clearPersistedWorkspace(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(PERSISTENCE_STORAGE_KEY);
  } catch {
    // Ignore storage errors in private browsing or restricted contexts.
  }
}
