import { useCallback, useSyncExternalStore } from 'react';
import { canViewProject } from '../../../lib/permissions';
import { addDaysIso, normalizeTaskDate, WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import { useAchilles } from '../../../store/AchillesContext';
import { registerStoreReset } from '../../../store/resetRegistry';
import type {
  MeetingActionItem,
  MeetingRecord,
  TranscriptEntry,
} from '../../../types/achilles';

export interface MeetingNotes {
  transcript: TranscriptEntry[];
  executiveSummary: string;
  keyDecisions: string[];
  actionItems: MeetingActionItem[];
  linkedAssetId?: string;
  projectId?: string;
}

let notesByMeetingId: ReadonlyMap<string, MeetingNotes> = new Map();
let pushedActionKeys: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

function actionKey(meetingId: string, actionItemId: string): string {
  return `${meetingId}:${actionItemId}`;
}

/** Builds an immutable map of seed meeting notes from the initial workspace snapshot. */
export function seedMeetingNotes(records: readonly MeetingRecord[]): void {
  const next = new Map<string, MeetingNotes>();
  const initialPushed = new Set<string>();
  for (const m of records) {
    next.set(m.id, {
      transcript: m.transcript,
      executiveSummary: m.executiveSummary,
      keyDecisions: m.keyDecisions,
      actionItems: m.actionItems,
      linkedAssetId: m.linkedAssetId,
      projectId: m.projectId,
    });
    for (const item of m.actionItems) {
      if (item.pushedTaskId) {
        initialPushed.add(actionKey(m.id, item.id));
      }
    }
  }
  notesByMeetingId = next;
  pushedActionKeys = initialPushed;
  emit();
}

export function getMeetingNotes(meetingId: string | null | undefined): MeetingNotes | null {
  if (!meetingId) return null;
  return notesByMeetingId.get(meetingId) ?? null;
}

export function useMeetingNotes(meetingId: string | null | undefined): MeetingNotes | null {
  useSyncExternalStore(subscribeNotes, getNotesMapSnapshot, getNotesMapSnapshot);
  return getMeetingNotes(meetingId);
}

function getNotesMapSnapshot(): ReadonlyMap<string, MeetingNotes> {
  return notesByMeetingId;
}

function getPushedSnapshot(): ReadonlySet<string> {
  return pushedActionKeys;
}

function subscribeNotes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePushedMeetingActions(): ReadonlySet<string> {
  return useSyncExternalStore(subscribeNotes, getPushedSnapshot, getPushedSnapshot);
}

export function isMeetingActionPushed(
  pushed: ReadonlySet<string>,
  meetingId: string,
  actionItemId: string
): boolean {
  return pushed.has(actionKey(meetingId, actionItemId));
}

export function markMeetingActionPushed(meetingId: string, actionItemId: string): void {
  const key = actionKey(meetingId, actionItemId);
  if (pushedActionKeys.has(key)) return;
  const next = new Set(pushedActionKeys);
  next.add(key);
  pushedActionKeys = next;
  emit();
}

export function resetMeetingNotesPushed(): void {
  if (pushedActionKeys.size === 0) return;
  pushedActionKeys = new Set();
  emit();
}

registerStoreReset(resetMeetingNotesPushed);

export function usePushMeetingActionToTasks() {
  const { currentUser, projects, teams, addTask, showToast } = useAchilles();

  return useCallback(
    (meetingId: string, meetingTitle: string, actionItemId: string) => {
      const notes = getMeetingNotes(meetingId);
      const item = notes?.actionItems.find((a) => a.id === actionItemId);
      if (!notes || !item) return;

      if (currentUser.orgRole === 'guest') {
        showToast(
          'Action restricted',
          'External guest accounts cannot push meeting action items into internal task queues.',
          'info'
        );
        return;
      }

      if (pushedActionKeys.has(actionKey(meetingId, actionItemId))) {
        showToast('Already in My Tasks', 'This meeting action item is already synced.', 'info');
        return;
      }

      const preferredProjId = notes.projectId;
      const preferredProj = preferredProjId
        ? projects.find((p) => p.id === preferredProjId && canViewProject(currentUser, p, teams))
        : undefined;
      const fallbackProj = projects.find(
        (p) => p.status !== 'archived' && canViewProject(currentUser, p, teams)
      );
      const resolvedProjectId = preferredProj?.id ?? fallbackProj?.id;

      addTask({
        title: item.title,
        dueDate: normalizeTaskDate(item.dueDate) || addDaysIso(WORKSPACE_TODAY_ISO, 1),
        priority: 'high',
        projectId: resolvedProjectId,
        sourceType: 'meetings',
        sourceLabel: meetingTitle.slice(0, 26),
        sourceModule: 'meetings',
        sourceEntityId: meetingId,
      });

      markMeetingActionPushed(meetingId, actionItemId);
      showToast(
        'Pushed to My Tasks',
        `"${item.title.slice(0, 42)}..." added from AI Minutes.`,
        'ai'
      );
    },
    [currentUser, projects, teams, addTask, showToast]
  );
}
