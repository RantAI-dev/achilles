import { achillesConferenceOf } from '../../api/queries/useCalendar';

/** How a save addresses the meeting switch: one occurrence, a split, the series, a plain row, or a new event. */
export type ConferenceEditScope = 'this' | 'following' | 'all' | 'single' | 'new';

export interface ConferenceEditInput {
  scope: ConferenceEditScope;
  /** The switch as the save leaves it; a hidden switch leaves it where the row had it. */
  want: boolean;
  /** Whether the edited row carried an Achilles link. */
  had: boolean;
  /** The series master once loaded, or null while it is loading or failed. */
  master: { conference: unknown } | null;
  masterError: boolean;
  /** The row the save returned, once known; only "following" needs it before its follow-up. */
  saved?: { id: string; conference: unknown } | null;
  oldMasterId?: string | null;
}

export type ConferenceFollowUp =
  | { kind: 'none' }
  | { kind: 'post'; target: 'master' | 'saved'; strict400: boolean }
  | { kind: 'delete'; target: 'master' | 'saved' }
  /** "following" off: only the returned row decides, and only once the save has returned. */
  | { kind: 'delete-saved-if-linked' };

export interface ConferenceEditPlan {
  /** Refuse the save with this form error before anything is sent. */
  refuse: string | null;
  /** The `conference` field of the PATCH, when the patch carries one. */
  patch: { present: true; value: unknown } | { present: false };
  followUp: ConferenceFollowUp;
}

const OMIT: ConferenceEditPlan['patch'] = { present: false };
const NONE: ConferenceFollowUp = { kind: 'none' };

function plan(patch: ConferenceEditPlan['patch'], followUp: ConferenceFollowUp): ConferenceEditPlan {
  return { refuse: null, patch, followUp };
}

/**
 * What a meeting-switch change puts in the PATCH and which `/conference` call may follow it.
 * "this" carries its meeting change in the PATCH itself; the other scopes keep the follow-up call.
 */
export function conferenceEditPlan(input: ConferenceEditInput): ConferenceEditPlan {
  const { scope, want, had } = input;
  if (want === had) return plan(OMIT, NONE);

  if (scope === 'this') {
    if (!want) return plan({ present: true, value: null }, NONE);
    if (input.master === null) {
      return {
        refuse: input.masterError ? 'The series could not be loaded.' : 'Loading the series…',
        patch: OMIT,
        followUp: NONE,
      };
    }
    // The master's stored object goes as it came: the server compares the whole object.
    if (achillesConferenceOf(input.master.conference) !== null) {
      return plan({ present: true, value: input.master.conference }, NONE);
    }
    return plan(OMIT, { kind: 'post', target: 'master', strict400: true });
  }

  if (scope === 'following' && !want) {
    const saved = input.saved ?? null;
    if (saved === null) return plan({ present: true, value: null }, { kind: 'delete-saved-if-linked' });
    const linked = achillesConferenceOf(saved.conference) !== null;
    const followUp: ConferenceFollowUp =
      linked && saved.id !== input.oldMasterId ? { kind: 'delete', target: 'saved' } : NONE;
    return plan({ present: true, value: null }, followUp);
  }

  if (want) return plan(OMIT, { kind: 'post', target: 'saved', strict400: false });
  return plan(OMIT, { kind: 'delete', target: 'saved' });
}

/** Puts the plan's `conference` field into a request body, or leaves the body untouched. */
export function applyConferencePatch(body: { conference?: unknown }, plan: ConferenceEditPlan): void {
  if (plan.patch.present) body.conference = plan.patch.value;
}
