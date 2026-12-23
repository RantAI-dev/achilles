import type { UserProfile } from '../../../types/achilles';
import { addCalendarDays, dateError, formatDate, isValidDate, nowIso, todayOr } from './dates';
import { addHistory, makeId } from './lifecycle';
import type {
  ManualRisk,
  Milestone,
  OutcomeState,
  ProjectDeliveryState,
  RiskLevel,
} from './types';

export interface MilestoneInput {
  title: string;
  date: string;
  required: boolean;
}

export function validateMilestoneInput(
  input: MilestoneInput
): { ok: true; value: Omit<Milestone, 'id'> } | { ok: false; error: string } {
  const title = input.title.trim();
  if (!title) return { ok: false, error: 'Enter a milestone name.' };
  if (title.length > 80) return { ok: false, error: 'Keep the milestone name under 80 characters.' };
  const dateErr = dateError(input.date, 'Milestone date');
  if (dateErr) return { ok: false, error: dateErr };
  return { ok: true, value: { title, date: input.date, done: false, required: input.required } };
}

export function addMilestone(
  delivery: ProjectDeliveryState,
  input: MilestoneInput,
  actorId: string,
  now = nowIso()
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string } {
  const valid = validateMilestoneInput(input);
  if (!valid.ok) return valid;
  const milestone: Milestone = { id: makeId('ms'), ...valid.value };
  const next = {
    ...delivery,
    milestones: [...delivery.milestones, milestone].sort((a, b) => a.date.localeCompare(b.date)),
  };
  return {
    ok: true,
    value: addHistory(next, actorId, 'Milestone added', `${milestone.title} · ${formatDate(milestone.date)}`, now),
  };
}

export function setMilestoneDone(
  delivery: ProjectDeliveryState,
  milestoneId: string,
  done: boolean,
  actorId: string,
  now = nowIso()
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string } {
  const milestone = delivery.milestones.find((m) => m.id === milestoneId);
  if (!milestone) return { ok: false, error: 'Milestone not found.' };
  const next = {
    ...delivery,
    milestones: delivery.milestones.map((m) => (m.id === milestoneId ? { ...m, done } : m)),
  };
  return {
    ok: true,
    value: addHistory(
      next,
      actorId,
      done ? 'Milestone reached' : 'Milestone reopened',
      milestone.title,
      now
    ),
  };
}

export interface RiskInput {
  title: string;
  ownerId: string;
  severity: RiskLevel;
  mitigation: string;
  targetDate: string;
}

export function validateRiskInput(
  input: RiskInput,
  users?: UserProfile[]
): { ok: true; value: Omit<ManualRisk, 'id' | 'resolved' | 'resolutionNote' | 'createdBy' | 'createdAt'> } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const title = input.title.trim();
  if (!title) errors.title = 'Enter a risk title.';
  else if (title.length > 120) errors.title = 'Keep the risk title under 120 characters.';
  if (!input.ownerId) errors.ownerId = 'Choose an owner for the risk.';
  else if (users && !users.some((user) => user.id === input.ownerId)) {
    errors.ownerId = 'Choose an available owner.';
  }
  if (!['Low', 'Medium', 'High'].includes(input.severity)) {
    errors.severity = 'Choose Low, Medium or High severity.';
  }
  const mitigation = input.mitigation.trim();
  if (!mitigation) errors.mitigation = 'Describe how the risk will be mitigated.';
  else if (mitigation.length > 500) errors.mitigation = 'Keep the mitigation under 500 characters.';
  const dateErr = dateError(input.targetDate, 'Review date');
  if (dateErr) errors.targetDate = dateErr;
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      title,
      ownerId: input.ownerId,
      severity: input.severity,
      mitigation,
      targetDate: input.targetDate,
    },
  };
}

export function addManualRisk(
  delivery: ProjectDeliveryState,
  risk: Omit<ManualRisk, 'id' | 'resolved' | 'resolutionNote' | 'createdBy' | 'createdAt'>,
  actorId: string,
  now = nowIso()
): ProjectDeliveryState {
  const entry: ManualRisk = {
    ...risk,
    id: makeId('risk'),
    resolved: false,
    resolutionNote: '',
    createdBy: actorId,
    createdAt: now,
  };
  return addHistory(
    { ...delivery, risks: [entry, ...delivery.risks] },
    actorId,
    'Risk logged',
    `${entry.title} · ${entry.severity}`,
    now
  );
}

export function resolveManualRisk(
  delivery: ProjectDeliveryState,
  riskId: string,
  note: string,
  actorId: string,
  options: { canManage: boolean; now?: string }
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string } {
  const risk = delivery.risks.find((candidate) => candidate.id === riskId);
  if (!risk) return { ok: false, error: 'Risk not found.' };
  if (!options.canManage && risk.ownerId !== actorId) {
    return { ok: false, error: 'Only the risk owner or project lead can resolve this risk.' };
  }
  const trimmed = note.trim();
  if (!trimmed) return { ok: false, error: 'Enter a resolution note before resolving the risk.' };
  if (trimmed.length > 500) return { ok: false, error: 'Keep the resolution note under 500 characters.' };
  const at = options.now ?? nowIso();
  const next = {
    ...delivery,
    risks: delivery.risks.map((candidate) =>
      candidate.id === riskId
        ? {
            ...candidate,
            resolved: true,
            resolutionNote: trimmed,
            resolvedBy: actorId,
            resolvedAt: at,
          }
        : candidate
    ),
  };
  return {
    ok: true,
    value: addHistory(next, actorId, 'Risk resolved', `${risk.title}: ${trimmed}`, at),
  };
}

export function reopenManualRisk(
  delivery: ProjectDeliveryState,
  riskId: string,
  actorId: string,
  options: { canManage: boolean; now?: string }
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string } {
  const risk = delivery.risks.find((candidate) => candidate.id === riskId);
  if (!risk) return { ok: false, error: 'Risk not found.' };
  if (!options.canManage && risk.ownerId !== actorId) {
    return { ok: false, error: 'Only the risk owner or project lead can reopen this risk.' };
  }
  const at = options.now ?? nowIso();
  const next = {
    ...delivery,
    risks: delivery.risks.map((candidate) =>
      candidate.id === riskId
        ? { ...candidate, resolved: false, resolutionNote: '', resolvedBy: undefined, resolvedAt: undefined }
        : candidate
    ),
  };
  return {
    ok: true,
    value: addHistory(next, actorId, 'Risk reopened', risk.title, at),
  };
}

export interface OutcomeConfigInput {
  label: string;
  unit: '%' | 'count';
  baseline: string;
  target: string;
  reviewDate: string;
}

export function validateOutcomeConfig(
  input: OutcomeConfigInput
): { ok: true; value: Pick<OutcomeState, 'label' | 'unit' | 'baseline' | 'target' | 'reviewDate'> } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const label = input.label.trim();
  if (!label) errors.label = 'Enter the outcome measure.';
  else if (label.length > 80) errors.label = 'Keep the outcome measure under 80 characters.';
  if (input.unit !== 'count' && input.unit !== '%') errors.unit = 'Choose count or %.';
  const parseNumber = (raw: string, field: string, optional = false) => {
    const trimmed = raw.trim();
    if (!trimmed && optional) return undefined;
    if (!trimmed || !/^-?\d+(\.\d+)?$/.test(trimmed)) {
      errors[field] = `Enter a valid number for ${field}.`;
      return undefined;
    }
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric)) {
      errors[field] = `Enter a valid number for ${field}.`;
      return undefined;
    }
    if (input.unit === '%' && (numeric < 0 || numeric > 100)) {
      errors[field] = 'Use a percentage between 0 and 100.';
    }
    if (input.unit === 'count' && numeric < 0) {
      errors[field] = 'Use a non-negative number.';
    }
    return numeric;
  };
  const baseline = parseNumber(input.baseline, 'baseline');
  const target = parseNumber(input.target, 'target');
  const dateErr = dateError(input.reviewDate, 'Review date');
  if (dateErr) errors.reviewDate = dateErr;
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: { label, unit: input.unit, baseline: baseline!, target: target!, reviewDate: input.reviewDate },
  };
}

export function saveOutcomeConfig(
  delivery: ProjectDeliveryState,
  input: OutcomeConfigInput,
  actorId: string,
  now = nowIso()
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string; errors?: Record<string, string> } {
  if (delivery.status === 'archived') {
    return { ok: false, error: 'Archived projects are read-only.' };
  }
  if (delivery.status === 'accepted' && delivery.outcome.observations.length > 0) {
    return { ok: false, error: 'The outcome definition is locked after results are recorded; add a new observation instead.' };
  }
  const valid = validateOutcomeConfig(input);
  if (!valid.ok) {
    return {
      ok: false,
      error: Object.values(valid.errors)[0] ?? 'Check the outcome values.',
      errors: valid.errors,
    };
  }
  const next = {
    ...delivery,
    outcome: { ...delivery.outcome, ...valid.value },
  };
  return {
    ok: true,
    value: addHistory(next, actorId, 'Outcome metric saved', valid.value.label, now),
  };
}

export function recordOutcome(
  delivery: ProjectDeliveryState,
  input: { actual: string; source: string; learning: string; actorId: string; now?: string }
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string; errors?: Record<string, string> } {
  if (delivery.status === 'archived') {
    return { ok: false, error: 'Archived projects are read-only.' };
  }
  if (!delivery.outcome.label) {
    return { ok: false, error: 'Define the outcome measure before recording a result.' };
  }
  const errors: Record<string, string> = {};
  const raw = input.actual.trim();
  if (!raw || !/^-?\d+(\.\d+)?$/.test(raw)) errors.actual = 'Enter a valid actual value.';
  const numeric = raw ? Number(raw) : NaN;
  if (Number.isFinite(numeric)) {
    if (delivery.outcome.unit === '%' && (numeric < 0 || numeric > 100)) {
      errors.actual = 'Use a percentage between 0 and 100.';
    }
    if (delivery.outcome.unit === 'count' && numeric < 0) {
      errors.actual = 'Use a non-negative number.';
    }
  }
  const source = input.source.trim();
  if (!source) errors.source = 'Enter the result source.';
  else if (source.length > 160) errors.source = 'Keep the source under 160 characters.';
  const learning = input.learning.trim();
  if (learning.length > 500) errors.learning = 'Keep the learning under 500 characters.';
  if (Object.keys(errors).length) {
    return {
      ok: false,
      error: Object.values(errors)[0] ?? 'Check the result values.',
      errors,
    };
  }
  const at = input.now ?? nowIso();
  const observedOn = at.slice(0, 10);
  const observation = {
    id: makeId('obs'),
    actual: numeric,
    source,
    learning,
    observedOn: isValidDate(observedOn) ? observedOn : todayOr(),
    actorId: input.actorId,
    at,
  };
  const next = {
    ...delivery,
    outcome: {
      ...delivery.outcome,
      actual: numeric,
      source,
      learning,
      observations: [...delivery.outcome.observations, observation],
    },
  };
  return {
    ok: true,
    value: addHistory(
      next,
      input.actorId,
      'Outcome recorded',
      `${delivery.outcome.label}: ${numeric}${delivery.outcome.unit === '%' ? '%' : ''} (${source})`,
      at
    ),
  };
}

export function targetMet(outcome: OutcomeState): boolean | null {
  if (outcome.actual === null) return null;
  return outcome.target < outcome.baseline
    ? outcome.actual <= outcome.target
    : outcome.actual >= outcome.target;
}

export function updateScopeBrief(
  delivery: ProjectDeliveryState,
  brief: string,
  actorId: string,
  reason = '',
  now = nowIso()
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string } {
  const trimmed = brief.trim();
  if (trimmed.length > 1000) return { ok: false, error: 'Keep the scope brief under 1000 characters.' };
  const note = reason.trim();
  if (note.length > 500) return { ok: false, error: 'Keep the reason under 500 characters.' };
  const next = { ...delivery, scope: { ...delivery.scope, brief: trimmed } };
  return {
    ok: true,
    value: addHistory(
      next,
      actorId,
      'Scope updated',
      note ? `Brief or product links updated. ${note}` : 'Brief or product links updated.',
      now
    ),
  };
}

export function updateOwnershipRecord(
  delivery: ProjectDeliveryState,
  leadName: string,
  actorId: string,
  now = nowIso()
): ProjectDeliveryState {
  return addHistory(delivery, actorId, 'Project lead changed', `Project lead set to ${leadName}.`, now);
}

export function defaultReviewDate(targetDate: string): string {
  return addCalendarDays(targetDate, 7);
}
