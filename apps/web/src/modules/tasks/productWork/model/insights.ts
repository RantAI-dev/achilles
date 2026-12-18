import type { WorkTeams } from '../../workTeams/contract';
import type {
  Metric,
  MetricDirection,
  Observation,
  ProductKey,
  ProductWorkspaceState,
} from './types';
import { isPercentUnit, newId } from './util';
import { linkedProjectIds } from './membership';

export interface MetricInput {
  name: string;
  unit: string;
  direction?: MetricDirection;
  baseline: number;
  target: number;
  featureId?: string;
  projectId?: string;
  releaseId?: string;
  ownerId: string;
  reviewDate: string;
  sourceKind: 'manual' | 'base';
}

export function unitAllowsNegative(unit: string): boolean {
  return /delta|variance|change|temperature|°|℃|℉|\bnet\b|\bbalance\b/i.test(unit);
}

export function validateMetricInput(
  state: ProductWorkspaceState,
  input: MetricInput
): string | null {
  if (!input.name.trim()) return 'Enter a metric name.';
  if (!input.unit.trim()) return 'Enter a unit.';
  if (!input.direction && input.baseline === input.target) {
    return 'Choose a direction when baseline equals target.';
  }
  if (!Number.isFinite(input.baseline) || !Number.isFinite(input.target)) {
    return 'Enter numeric baseline and target values.';
  }
  const hasFeature = !!input.featureId;
  const hasProject = !!input.projectId;
  if (Number(hasFeature) + Number(hasProject) !== 1) {
    return 'Choose exactly one feature or project for this metric.';
  }
  if (input.featureId && !state.features.some((feature) => feature.id === input.featureId)) {
    return 'Choose a feature in this product.';
  }
  if (input.unit.trim() === '%') {
    for (const value of [input.baseline, input.target]) {
      if (value < 0 || value > 100) return 'Enter percentages up to 100.';
    }
  } else if (!unitAllowsNegative(input.unit) && (input.baseline < 0 || input.target < 0)) {
    return 'Negative values are not valid for this unit.';
  }
  if (input.releaseId) {
    if (!input.featureId) return 'Choose a release only on a feature metric.';
    const release = state.releases.find((entry) => entry.id === input.releaseId);
    if (!release || release.status !== 'Released') return 'Choose a released version.';
    const featureIds = release.snapshot?.features.map((entry) => entry.id) ?? [];
    if (!featureIds.includes(input.featureId)) {
      return 'Choose a release that contains this feature.';
    }
  }
  if (!input.ownerId) return 'Choose a metric owner.';
  if (!input.reviewDate) return 'Choose a review date.';
  return null;
}

export function buildMetric(
  state: ProductWorkspaceState,
  input: MetricInput
): Metric {
  return {
    id: newId('met'),
    productKey: state.productKey,
    name: input.name.trim(),
    unit: input.unit.trim(),
    direction:
      input.direction ?? (input.target < input.baseline ? 'decrease' : 'increase'),
    baseline: input.baseline,
    target: input.target,
    featureId: input.featureId,
    projectId: input.projectId,
    releaseId: input.releaseId,
    ownerId: input.ownerId,
    reviewDate: input.reviewDate,
    sourceKind: input.sourceKind,
    observations: [],
  };
}

export interface ObservationInput {
  value: number;
  period: string;
  source: string;
  learning: string;
  supersedesId?: string;
}

export function validateObservationInput(
  metric: Metric,
  input: ObservationInput
): string | null {
  if (!Number.isFinite(input.value)) return 'Enter a numeric observed value.';
  if (isPercentUnit(metric.unit) || metric.unit.trim() === '%') {
    if (input.value < 0 || input.value > 100) return 'Enter percentages up to 100.';
  } else if (!unitAllowsNegative(metric.unit) && input.value < 0) {
    return 'Negative values are not valid for this unit.';
  }
  if (!input.period.trim()) return 'Choose the observation period.';
  if (!input.source.trim()) return 'Name the observation source.';
  if (input.supersedesId && !metric.observations.some((entry) => entry.id === input.supersedesId)) {
    return 'Choose an existing observation to correct.';
  }
  return null;
}

export function appendObservation(
  metric: Metric,
  input: ObservationInput,
  recordedBy: string,
  recordedAt: string
): { metric: Metric; observation: Observation; error?: string } {
  const error = validateObservationInput(metric, input);
  if (error) {
    return {
      metric,
      observation: {
        id: '',
        value: 0,
        period: '',
        source: '',
        recordedBy,
        recordedAt,
        learning: '',
      },
      error,
    };
  }
  const observation: Observation = {
    id: newId('obs'),
    value: input.value,
    period: input.period,
    source: input.source.trim(),
    recordedBy,
    recordedAt,
    learning: input.learning.trim(),
    supersedesId: input.supersedesId,
  };
  return {
    metric: { ...metric, observations: [...metric.observations, observation] },
    observation,
  };
}

export function latestObservation(metric: Metric): Observation | undefined {
  const superseded = new Set(
    metric.observations
      .map((observation) => observation.supersedesId)
      .filter((id): id is string => !!id)
  );
  const candidates = metric.observations.filter(
    (observation) => !superseded.has(observation.id)
  );
  if (!candidates.length) return undefined;
  return [...candidates].sort((a, b) => {
    const period = b.period.localeCompare(a.period);
    if (period !== 0) return period;
    return b.recordedAt.localeCompare(a.recordedAt);
  })[0];
}

export function targetReached(metric: Metric, value: number): boolean {
  return metric.direction === 'decrease' ? value <= metric.target : value >= metric.target;
}

export function relativeProgress(metric: Metric, value: number): number | null {
  if (metric.baseline === metric.target) return null;
  return ((value - metric.baseline) / (metric.target - metric.baseline)) * 100;
}

export function progressBarWidth(metric: Metric, value: number): number | null {
  const raw = relativeProgress(metric, value);
  if (raw === null) return null;
  return Math.max(0, Math.min(100, raw));
}

export type MetricStatus = 'Met' | 'Pending' | 'Missed';

export function metricStatus(metric: Metric, today: string): MetricStatus {
  const latest = latestObservation(metric);
  if (!latest) return 'Pending';
  if (targetReached(metric, latest.value)) return 'Met';
  return today > metric.reviewDate ? 'Missed' : 'Pending';
}

export function metricStatusForAll(
  metrics: Metric[],
  today: string
): MetricStatus {
  if (!metrics.length) return 'Pending';
  const statuses = metrics.map((metric) => metricStatus(metric, today));
  if (statuses.every((status) => status === 'Met')) return 'Met';
  if (statuses.some((status) => status === 'Pending')) return 'Pending';
  return 'Missed';
}

export function formatMetricValue(metric: Metric, value: number): string {
  const numeric = Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, '');
  if (metric.unit.trim() === '%') return `${numeric}%`;
  return `${numeric} ${metric.unit.trim()}`;
}

export function formatRelativeProgress(metric: Metric, value: number): string | null {
  const progress = relativeProgress(metric, value);
  if (progress === null) return null;
  return `${progress.toFixed(1).replace(/\.0$/, '')}%`;
}

export function followUpKey(observationId: string, destination: ProductKey | null): string {
  return `${observationId}::${destination ?? 'standalone'}`;
}

export function destinationsForProject(
  teams: WorkTeams,
  productKeys: ProductKey[],
  projectId?: string
): ProductKey[] {
  if (!projectId) return [];
  return productKeys.filter((key) => linkedProjectIds(teams, key).includes(projectId));
}

export function followUpTitle(sourceTitle: string): string {
  return `Follow-up from ${sourceTitle}`;
}
