import { describe, expect, it } from 'bun:test';
import { applyConferencePatch, conferenceEditPlan, type ConferenceEditInput } from '../conferenceEdit';

const MASTER_ID = '0193b2c4-0000-7000-8000-0000000000e1';
const NEW_MASTER_ID = '0193b2c4-0000-7000-8000-0000000000e8';
// Key order and extra keys are deliberate: the stored object must travel unchanged.
const MASTER_CONFERENCE = { joinUrl: 'https://meet.test/weekly', meetingId: '0193b2c4-0000-7000-8000-0000000000f1', provider: 'achilles', extra: 'kept' };
const OTHER = { provider: 'zoom', joinUrl: 'https://zoom.test/x' };

const base: ConferenceEditInput = {
  scope: 'this',
  want: true,
  had: false,
  master: { conference: MASTER_CONFERENCE },
  masterError: false,
};

describe('conferenceEditPlan', () => {
  it('"this" off clears only that occurrence in the PATCH and follows up with nothing', () => {
    expect(conferenceEditPlan({ ...base, want: false, had: true })).toEqual({
      refuse: null,
      patch: { present: true, value: null },
      followUp: { kind: 'none' },
    });
  });

  it('"this" on with a master link sends the stored object unchanged', () => {
    const plan = conferenceEditPlan(base);
    expect(plan.refuse).toBeNull();
    expect(plan.patch.present).toBe(true);
    if (plan.patch.present) expect(plan.patch.value).toBe(MASTER_CONFERENCE);
    expect(plan.followUp).toEqual({ kind: 'none' });
  });

  it('"this" on without a master Achilles link posts to the occurrence route afterwards', () => {
    expect(conferenceEditPlan({ ...base, master: { conference: null } }).followUp).toEqual({
      kind: 'post',
      target: 'occurrence',
      strict400: true,
    });
    expect(conferenceEditPlan({ ...base, master: { conference: OTHER } }).followUp).toEqual({
      kind: 'post',
      target: 'occurrence',
      strict400: true,
    });
    expect(conferenceEditPlan({ ...base, master: { conference: OTHER } }).patch).toEqual({ present: false });
  });

  it('"all"/"following" with the switch left on over an own meeting and no series link posts to the saved row', () => {
    for (const scope of ['all', 'following'] as const) {
      expect(
        conferenceEditPlan({ ...base, scope, want: true, had: true, master: { conference: null } }).followUp,
      ).toEqual({ kind: 'post', target: 'saved', strict400: false });
      expect(
        conferenceEditPlan({ ...base, scope, want: true, had: true, master: { conference: MASTER_CONFERENCE } }).followUp,
      ).toEqual({ kind: 'none' });
    }
  });

  it('"this" on refuses while the master is loading or failed', () => {
    expect(conferenceEditPlan({ ...base, master: null }).refuse).toBe('Loading the series…');
    expect(conferenceEditPlan({ ...base, master: null, masterError: true }).refuse).toBe('The series could not be loaded.');
    // An untouched switch never needs the master.
    expect(conferenceEditPlan({ ...base, master: null, want: true, had: true }).refuse).toBeNull();
  });

  it('an untouched switch sends no conference field and no follow-up in any scope', () => {
    for (const scope of ['this', 'following', 'all', 'single', 'new'] as const) {
      const plan = conferenceEditPlan({ ...base, scope, want: true, had: true, master: null });
      expect(plan.patch).toEqual({ present: false });
      expect(plan.followUp).toEqual({ kind: 'none' });
    }
  });

  it('"following" off clears in the PATCH and deletes only a linked new series', () => {
    const before = conferenceEditPlan({ ...base, scope: 'following', want: false, had: true, saved: null });
    expect(before.patch).toEqual({ present: true, value: null });
    expect(before.followUp).toEqual({ kind: 'delete-saved-if-linked' });

    const linkedNew = { id: NEW_MASTER_ID, conference: MASTER_CONFERENCE };
    expect(
      conferenceEditPlan({ ...base, scope: 'following', want: false, had: true, saved: linkedNew, oldMasterId: MASTER_ID }).followUp,
    ).toEqual({ kind: 'delete', target: 'saved' });
    expect(
      conferenceEditPlan({ ...base, scope: 'following', want: false, had: true, saved: { id: NEW_MASTER_ID, conference: null }, oldMasterId: MASTER_ID }).followUp,
    ).toEqual({ kind: 'none' });
    expect(
      conferenceEditPlan({ ...base, scope: 'following', want: false, had: true, saved: { id: MASTER_ID, conference: MASTER_CONFERENCE }, oldMasterId: MASTER_ID }).followUp,
    ).toEqual({ kind: 'none' });
  });

  it('"following" on, "all", single and new keep the follow-up call and omit the field', () => {
    expect(conferenceEditPlan({ ...base, scope: 'following' }).followUp).toEqual({ kind: 'post', target: 'saved', strict400: false });
    expect(conferenceEditPlan({ ...base, scope: 'all' }).followUp).toEqual({ kind: 'post', target: 'saved', strict400: false });
    expect(conferenceEditPlan({ ...base, scope: 'all', want: false, had: true }).followUp).toEqual({ kind: 'delete', target: 'saved' });
    expect(conferenceEditPlan({ ...base, scope: 'single', want: false, had: true }).followUp).toEqual({ kind: 'delete', target: 'saved' });
    expect(conferenceEditPlan({ ...base, scope: 'new' }).followUp).toEqual({ kind: 'post', target: 'saved', strict400: false });
    for (const scope of ['following', 'all', 'single', 'new'] as const) {
      expect(conferenceEditPlan({ ...base, scope }).patch).toEqual({ present: false });
    }
  });

  it('applyConferencePatch writes the field only when the plan carries one', () => {
    const body: { conference?: unknown } = {};
    applyConferencePatch(body, conferenceEditPlan({ ...base, want: false, had: true }));
    expect(body).toEqual({ conference: null });
    const untouched: { conference?: unknown } = {};
    applyConferencePatch(untouched, conferenceEditPlan(base));
    expect(untouched).toEqual({ conference: MASTER_CONFERENCE });
  });
});
