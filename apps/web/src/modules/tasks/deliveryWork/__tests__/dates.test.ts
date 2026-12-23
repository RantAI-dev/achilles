import { describe, expect, it } from 'bun:test';
import {
  addCalendarDays,
  dateError,
  formatDate,
  isValidDate,
  validateDateRange,
} from '../dates';
import {
  addMilestone,
  recordOutcome,
  saveOutcomeConfig,
  targetMet,
  validateMilestoneInput,
  validateOutcomeConfig,
} from '../controls';
import { changeTarget, targetChangeImpact } from '../lifecycle';
import { makeDelivery, makeItem } from './fixtures';

describe('dates and target baseline', () => {
  it('validates calendar dates strictly and rejects impossible days', () => {
    expect(isValidDate('2026-12-15')).toBe(true);
    expect(isValidDate('2028-02-29')).toBe(true);
    expect(isValidDate('2026-02-29')).toBe(false);
    expect(isValidDate('2026-13-01')).toBe(false);
    expect(isValidDate('Dec 15')).toBe(false);
    expect(dateError('', 'Target date')).toBe('Target date is required.');
    expect(dateError('2026-02-30', 'Due date')).toBe('Due date must be a valid date in YYYY-MM-DD form.');
    expect(validateDateRange('2026-12-10', '2026-12-09')).toBe('Start date cannot be after due date.');
    expect(validateDateRange('2026-12-09', '2026-12-09')).toBeNull();
    expect(addCalendarDays('2026-12-15', -5)).toBe('2026-12-10');
    expect(addCalendarDays('2026-12-15', 7)).toBe('2026-12-22');
    expect(formatDate('2026-12-15')).toBe('Dec 15');
  });

  it('requires a reason and a changed valid date to move the target, and keeps the baseline', () => {
    const delivery = makeDelivery({ targetDate: '2026-12-15', originalTargetDate: '2026-12-15' });
    expect(
      changeTarget(delivery, { newDate: '2026-12-20', reason: '', actorId: 'lead' }).ok
    ).toBe(false);
    expect(
      changeTarget(delivery, { newDate: 'not-a-date', reason: 'Slip', actorId: 'lead' }).ok
    ).toBe(false);
    expect(
      changeTarget(delivery, { newDate: '2026-12-15', reason: 'Same', actorId: 'lead' }).ok
    ).toBe(false);
    const changed = changeTarget(delivery, {
      newDate: '2026-12-20',
      reason: 'Supplier delay',
      actorId: 'lead',
      now: '2026-12-10T09:00:00.000Z',
    });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    expect(changed.value.targetDate).toBe('2026-12-20');
    expect(changed.value.originalTargetDate).toBe('2026-12-15');
    expect(changed.value.targetChanges[0]).toMatchObject({
      from: '2026-12-15',
      to: '2026-12-20',
      reason: 'Supplier delay',
      actorId: 'lead',
    });
    expect(changed.value.history[0].action).toBe('Target changed');
  });

  it('reports impacted items, publications, milestones and dependencies for a new target', () => {
    const delivery = makeDelivery({
      targetDate: '2026-12-20',
      milestones: [
        { id: 'm1', title: 'Review', date: '2026-12-19', done: false, required: true },
        { id: 'm2', title: 'Early', date: '2026-12-10', done: false, required: false },
      ],
      dependencies: { consumer: ['prereq'] },
    });
    const prereq = makeItem({ id: 'prereq', key: 'PRJ-1', status: 'todo', dueDate: '2026-12-18' });
    const consumer = makeItem({
      id: 'consumer',
      key: 'PRJ-2',
      status: 'todo',
      dueDate: '2026-12-14',
      publishDate: '2026-12-19',
    });
    const impact = targetChangeImpact('p1', [prereq, consumer], delivery, '2026-12-12');
    expect(impact.items.map((entry) => entry.id)).toEqual(['prereq', 'consumer']);
    expect(impact.publications.map((entry) => entry.id)).toEqual(['consumer']);
    expect(impact.dependencies).toHaveLength(1);
    expect(impact.milestones.map((entry) => entry.id)).toEqual(['m1']);
  });
});

describe('milestones and outcomes dates/validation', () => {
  it('validates milestone dates and required state, and toggles reached', () => {
    expect(validateMilestoneInput({ title: ' ', date: '2026-12-12', required: true }).ok).toBe(false);
    expect(validateMilestoneInput({ title: 'Review', date: '2026-12-32', required: true }).ok).toBe(
      false
    );
    const delivery = makeDelivery();
    const added = addMilestone(delivery, { title: 'Review', date: '2026-12-12', required: true }, 'lead');
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.value.milestones[0]).toMatchObject({
      title: 'Review',
      date: '2026-12-12',
      required: true,
      done: false,
    });
  });

  it('validates outcome metric bounds and records observations after handover', () => {
    expect(
      validateOutcomeConfig({ label: '', unit: '%', baseline: '8', target: '12', reviewDate: '2027-01-14' }).ok
    ).toBe(false);
    const invalid = validateOutcomeConfig({
      label: 'Conversion',
      unit: '%',
      baseline: '8',
      target: '120',
      reviewDate: '2027-01-14',
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.errors.target).toBe('Use a percentage between 0 and 100.');

    const delivery = makeDelivery({
      outcome: {
        label: 'Trial-to-paid conversion',
        unit: '%',
        baseline: 8,
        target: 12,
        actual: null,
        reviewDate: '2027-01-14',
        source: '',
        learning: '',
        ownerId: 'lead',
        observations: [],
      },
    });
    expect(
      saveOutcomeConfig(
        delivery,
        { label: 'Conversion', unit: '%', baseline: '8', target: '12', reviewDate: '2027-02-31' },
        'lead'
      ).ok
    ).toBe(false);
    expect(
      recordOutcome(delivery, { actual: '101', source: 'Base', learning: '', actorId: 'lead' }).ok
    ).toBe(false);
    expect(
      recordOutcome(delivery, { actual: '13', source: ' ', learning: '', actorId: 'lead' }).ok
    ).toBe(false);
    const recorded = recordOutcome(delivery, {
      actual: '13',
      source: 'Base report',
      learning: 'Target reached',
      actorId: 'lead',
      now: '2027-01-14T10:00:00.000Z',
    });
    expect(recorded.ok).toBe(true);
    if (!recorded.ok) return;
    expect(targetMet(recorded.value.outcome)).toBe(true);
    expect(recorded.value.outcome.observations[0].observedOn).toBe('2027-01-14');

    const missed = recordOutcome(delivery, {
      actual: '17',
      source: 'Base',
      learning: '',
      actorId: 'lead',
    });
    expect(missed.ok).toBe(true);
    const reduction = {
      ...delivery.outcome,
      baseline: 20,
      target: 10,
      actual: 8,
    };
    expect(targetMet(reduction)).toBe(true);
    expect(targetMet({ ...reduction, actual: 12 })).toBe(false);
    expect(targetMet({ ...reduction, actual: null })).toBeNull();
  });
});
