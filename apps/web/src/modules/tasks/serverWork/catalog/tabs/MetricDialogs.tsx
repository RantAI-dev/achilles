import { useMemo, useState } from 'react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../../api/errors';
import { getTimezoneIana } from '../../../../../lib/schedule';
import { useCalendarUiStore } from '../../../../../store/calendarUiStore';
import { calendarNowInZone } from '../../../../calendar/calendarNow';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';
import type {
  MetricDetail,
  MetricObservation,
  ObservationFollowup,
} from '../client';
import {
  useCatalogApi,
  useIdempotencyKey,
  useMetricObservationsQuery,
  useProductsQuery,
  useReleasesQuery,
} from '../data';
import { useDirectoryIdentity } from '../../contexts/identity';
import {
  Field,
  InlineAlert,
  dialogContentClass,
  inputClass,
  selectClass,
  textareaClass,
} from '../ui';

export interface MetricTargets {
  features: Array<{ id: string; name: string }>;
  projects: Array<{ id: string; name: string }>;
  keyResults: Array<{ id: string; name: string }>;
}

export function AddMetricDialog({
  product,
  targets,
  onClose,
  onSaved,
}: {
  product: WorkProduct;
  targets: MetricTargets;
  onClose: () => void;
  onSaved: (metric: MetricDetail) => void;
}) {
  const { catalog, invalidate } = useCatalogApi();
  const { currentUser, activeUsers } = useDirectoryIdentity();
  const keys = useIdempotencyKey();
  const kinds = useMemo(() => {
    const list: Array<'feature' | 'project' | 'key_result'> = [];
    if (targets.features.length > 0) list.push('feature');
    if (targets.projects.length > 0) list.push('project');
    if (targets.keyResults.length > 0) list.push('key_result');
    return list;
  }, [targets]);
  const [kind, setKind] = useState<'feature' | 'project' | 'key_result'>(kinds[0] ?? 'feature');
  const [targetId, setTargetId] = useState(
    kinds[0] === 'feature'
      ? targets.features[0]?.id ?? ''
      : kinds[0] === 'project'
        ? targets.projects[0]?.id ?? ''
        : targets.keyResults[0]?.id ?? '',
  );
  const [name, setName] = useState('');
  const [unit, setUnit] = useState('count');
  const [direction, setDirection] = useState('higher_is_better');
  const [baseline, setBaseline] = useState('0');
  const [target, setTarget] = useState('100');
  const [ownerId, setOwnerId] = useState(currentUser.id);
  const [windowLabel, setWindowLabel] = useState('');
  const [reviewOn, setReviewOn] = useState('');
  const [sourceKind, setSourceKind] = useState('manual');
  const [sourceRef, setSourceRef] = useState('');
  const [releaseId, setReleaseId] = useState('');
  const releasesQuery = useReleasesQuery(product.id);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const ownerOptions = activeUsers.some((user) => user.id === ownerId)
    ? activeUsers
    : [currentUser, ...activeUsers];
  const optionsFor = (value: typeof kind) =>
    value === 'feature' ? targets.features : value === 'project' ? targets.projects : targets.keyResults;
  const releaseOptions = useMemo(
    () =>
      (releasesQuery.data ?? []).filter((release) => {
        if (!targetId) return false;
        if (release.featureIds.includes(targetId)) return true;
        return (release.snapshot?.features ?? []).some((feature) => feature.featureId === targetId);
      }),
    [releasesQuery.data, targetId],
  );

  const changeKind = (next: typeof kind) => {
    setKind(next);
    setTargetId(optionsFor(next)[0]?.id ?? '');
    setReleaseId('');
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    if (!name.trim()) {
      setError('Enter a metric name.');
      return;
    }
    if (!targetId) {
      setError('Choose a feature, project or key result for this metric.');
      return;
    }
    const baselineValue = Number(baseline);
    const targetValue = Number(target);
    if (!Number.isFinite(baselineValue) || !Number.isFinite(targetValue)) {
      setError('Enter numeric baseline and target values.');
      return;
    }
    const body = {
      name: name.trim(),
      unit,
      direction,
      baseline: baselineValue,
      target: targetValue,
      ownerId,
      windowLabel: windowLabel.trim(),
      reviewOn: reviewOn || null,
      sourceKind,
      sourceRef: sourceRef.trim() || null,
      featureId: kind === 'feature' ? targetId : null,
      projectId: kind === 'project' ? targetId : null,
      keyResultId: kind === 'key_result' ? targetId : null,
      releaseId: kind === 'feature' && releaseId ? releaseId : null,
    };
    setError(null);
    setPending(true);
    try {
      const created = await catalog.createMetric(body, keys.keyFor(body));
      keys.reset();
      void invalidate();
      onSaved(created);
    } catch (err) {
      setError(formatUserFacingError(err, 'The metric could not be saved. Try again.'));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title="Add metric"
        description={`Metrics belong to exactly one feature, project or key result in ${product.name}.`}
        className={dialogContentClass}
      >
        <form aria-label="Add metric" onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            {kinds.length === 0 ? (
              <p role="status" className="text-xs text-fg-2">
                Create a feature, link a project or add a key result before measuring results.
              </p>
            ) : null}
            <Field label="Metric name" htmlFor="metric-name">
              <input id="metric-name" value={name} disabled={pending} onChange={(e) => setName(e.target.value)} className={inputClass} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Measures" htmlFor="metric-kind">
                <select id="metric-kind" value={kind} disabled={pending || kinds.length === 0} onChange={(e) => changeKind(e.target.value as typeof kind)} className={selectClass}>
                  {kinds.includes('feature') && <option value="feature">Feature</option>}
                  {kinds.includes('project') && <option value="project">Project</option>}
                  {kinds.includes('key_result') && <option value="key_result">Key result</option>}
                </select>
              </Field>
              <Field label="Target record" htmlFor="metric-target">
                <select id="metric-target" value={targetId} disabled={pending || kinds.length === 0} onChange={(e) => { setTargetId(e.target.value); setReleaseId(''); }} className={selectClass}>
                  {optionsFor(kind).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                </select>
              </Field>
              <Field label="Unit" htmlFor="metric-unit">
                <select id="metric-unit" value={unit} disabled={pending} onChange={(e) => setUnit(e.target.value)} className={selectClass}>
                  <option value="count">Count</option>
                  <option value="proportion_percent">Proportion (%)</option>
                  <option value="percent">Percent</option>
                  <option value="days">Days</option>
                  <option value="hours">Hours</option>
                  <option value="number">Number</option>
                  <option value="currency">Currency</option>
                </select>
              </Field>
              <Field label="Direction" htmlFor="metric-direction">
                <select id="metric-direction" value={direction} disabled={pending} onChange={(e) => setDirection(e.target.value)} className={selectClass}>
                  <option value="higher_is_better">Higher is better</option>
                  <option value="lower_is_better">Lower is better</option>
                </select>
              </Field>
              <Field label="Baseline" htmlFor="metric-baseline">
                <input id="metric-baseline" type="number" step="any" value={baseline} disabled={pending} onChange={(e) => setBaseline(e.target.value)} className={inputClass} />
              </Field>
              <Field label="Target" htmlFor="metric-target-value">
                <input id="metric-target-value" type="number" step="any" value={target} disabled={pending} onChange={(e) => setTarget(e.target.value)} className={inputClass} />
              </Field>
              <Field label="Owner" htmlFor="metric-owner">
                <select id="metric-owner" value={ownerId} disabled={pending} onChange={(e) => setOwnerId(e.target.value)} className={selectClass}>
                  {ownerOptions.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
                </select>
              </Field>
              <Field label="Measurement window" htmlFor="metric-window">
                <input id="metric-window" value={windowLabel} disabled={pending} placeholder="e.g. 2026-Q4" onChange={(e) => setWindowLabel(e.target.value)} className={inputClass} />
              </Field>
              <Field label="Review date" htmlFor="metric-review">
                <input id="metric-review" type="date" value={reviewOn} disabled={pending} onChange={(e) => setReviewOn(e.target.value)} className={inputClass} />
              </Field>
              <Field label="Source" htmlFor="metric-source">
                <select id="metric-source" value={sourceKind} disabled={pending} onChange={(e) => setSourceKind(e.target.value)} className={selectClass}>
                  <option value="manual">Manual</option>
                  <option value="base">Base</option>
                </select>
              </Field>
              <Field label="Source reference" htmlFor="metric-source-ref">
                <input id="metric-source-ref" value={sourceRef} disabled={pending} onChange={(e) => setSourceRef(e.target.value)} className={inputClass} />
              </Field>
              {kind === 'feature' && (
                <Field label="Related release" htmlFor="metric-release" hint="Optional. The release must include this feature.">
                  <select id="metric-release" value={releaseId} disabled={pending} onChange={(e) => setReleaseId(e.target.value)} className={selectClass}>
                    <option value="">No release</option>
                    {releaseOptions.map((release) => <option key={release.id} value={release.id}>{release.name}</option>)}
                  </select>
                </Field>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button type="submit" size="sm" disabled={pending || kinds.length === 0}>{pending ? 'Saving…' : 'Save metric'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ObservationDialog({
  metric,
  correcting,
  initialSupersedesId,
  onClose,
  onSaved,
}: {
  metric: MetricDetail;
  correcting?: boolean;
  initialSupersedesId?: string;
  onClose: () => void;
  onSaved: (observation: MetricObservation) => void;
}) {
  const { catalog, invalidate } = useCatalogApi();
  const keys = useIdempotencyKey();
  const observationsQuery = useMetricObservationsQuery(metric.id);
  const observations = observationsQuery.data ?? [];
  const primaryIanaTz = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const [value, setValue] = useState('');
  const [observedOn, setObservedOn] = useState(() => calendarNowInZone(Date.now(), primaryIanaTz).dateIso);
  const [sourceKind, setSourceKind] = useState('manual');
  const [sourceRef, setSourceRef] = useState('');
  const [learning, setLearning] = useState('');
  const [supersedesId, setSupersedesId] = useState(initialSupersedesId ?? '');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const numeric = Number(value);
    if (value.trim() === '' || !Number.isFinite(numeric)) {
      setError('Enter a numeric observed value.');
      return;
    }
    if (!observedOn) {
      setError('Choose the observed date.');
      return;
    }
    if (metric.unit === 'proportion_percent' && (numeric < 0 || numeric > 100)) {
      setError('Proportion percentages must stay between 0 and 100.');
      return;
    }
    if (['count', 'days', 'hours'].includes(metric.unit) && numeric < 0) {
      setError('This unit cannot be negative.');
      return;
    }
    const body = {
      value: numeric,
      observedOn,
      sourceKind,
      sourceRef: sourceRef.trim() || null,
      learning: learning.trim(),
      supersedesId: supersedesId || null,
    };
    setError(null);
    setPending(true);
    try {
      const created = await catalog.recordObservation(metric.id, body, keys.keyFor(body));
      keys.reset();
      void invalidate();
      onSaved(created);
    } catch (err) {
      setError(formatUserFacingError(err, 'The observation could not be recorded. Try again.'));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title={`${correcting ? 'Correct observation' : 'Log observation'} · ${metric.name}`}
        description="Observations are append-only. Corrections add a new observation that references the previous one."
        className={dialogContentClass}
      >
        <form aria-label={correcting ? 'Correct observation' : 'Log observation'} onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={`Observed value (${metric.unit})`} htmlFor="observation-value">
                <input id="observation-value" type="number" step="any" value={value} disabled={pending} onChange={(e) => setValue(e.target.value)} className={inputClass} />
              </Field>
              <Field label="Observed on" htmlFor="observation-date">
                <input id="observation-date" type="date" value={observedOn} disabled={pending} onChange={(e) => setObservedOn(e.target.value)} className={inputClass} />
              </Field>
              <Field label="Source" htmlFor="observation-source">
                <select id="observation-source" value={sourceKind} disabled={pending} onChange={(e) => setSourceKind(e.target.value)} className={selectClass}>
                  <option value="manual">Manual</option>
                  <option value="base">Base</option>
                </select>
              </Field>
              <Field label="Source reference" htmlFor="observation-source-ref">
                <input id="observation-source-ref" value={sourceRef} disabled={pending} onChange={(e) => setSourceRef(e.target.value)} className={inputClass} />
              </Field>
            </div>
            <Field label="Corrects observation" htmlFor="observation-supersedes" hint="Optional. Choose an earlier observation to correct.">
              <select id="observation-supersedes" value={supersedesId} disabled={pending} onChange={(e) => setSupersedesId(e.target.value)} className={selectClass}>
                <option value="">No correction</option>
                {observations.slice().sort((a, b) => b.observedOn.localeCompare(a.observedOn)).map((entry) => (
                  <option key={entry.id} value={entry.id}>{entry.value} · {entry.observedOn}</option>
                ))}
              </select>
            </Field>
            <Field label="Learning" htmlFor="observation-learning">
              <textarea id="observation-learning" value={learning} disabled={pending} onChange={(e) => setLearning(e.target.value)} className={textareaClass} />
            </Field>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button type="submit" size="sm" disabled={pending}>{pending ? 'Saving…' : 'Save observation'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function FollowUpDialog({
  product: currentProduct,
  metric,
  observationId,
  onClose,
  onSaved,
}: {
  product: WorkProduct;
  metric: MetricDetail;
  observationId: string;
  onClose: () => void;
  onSaved: (followup: ObservationFollowup) => void;
}) {
  const { catalog, invalidate } = useCatalogApi();
  const { currentUser, activeUsers } = useDirectoryIdentity();
  const keys = useIdempotencyKey();
  const productsQuery = useProductsQuery();
  const currentProductId = currentProduct.id;
  const products = productsQuery.isError || (productsQuery.isSuccess && productsQuery.data.length === 0)
    ? [currentProduct]
    : productsQuery.data ?? [currentProduct];
  const productOptions = useMemo(() => {
    if (metric.featureId) {
      const current = products.find((entry) => entry.id === currentProductId);
      return current ? [current] : [];
    }
    const active = products.filter((entry) => !entry.isArchived);
    if (active.some((entry) => entry.id === currentProductId)) return active;
    const fallback = products.find((entry) => entry.id === currentProductId);
    return fallback ? [fallback, ...active] : active;
  }, [metric.featureId, products, currentProductId]);
  const [productId, setProductId] = useState(
    productOptions.some((entry) => entry.id === currentProductId)
      ? currentProductId
      : productOptions[0]?.id ?? '',
  );
  const [title, setTitle] = useState(`Follow-up · ${metric.name}`);
  const [ownerId, setOwnerId] = useState(currentUser.id);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const ownerOptions = activeUsers.some((user) => user.id === ownerId)
    ? activeUsers
    : [currentUser, ...activeUsers];

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    if (!title.trim()) {
      setError('Enter a follow-up title.');
      return;
    }
    const body = { productId: productId || null, title: title.trim(), ownerId };
    setError(null);
    setPending(true);
    try {
      const created = await catalog.createFollowup(observationId, body, keys.keyFor(body));
      keys.reset();
      void invalidate();
      onSaved(created);
    } catch (err) {
      setError(
        isApiError(err, 'conflict')
          ? 'A follow-up already exists for this observation and product.'
          : formatUserFacingError(err, 'The follow-up could not be created. Try again.'),
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title="Create follow-up"
        description={
          productOptions.length === 0
            ? 'No linked product is visible, so this creates a standalone work item.'
            : 'Choose the product that owns the follow-up opportunity, or leave no product to create a standalone task.'
        }
        className={dialogContentClass}
      >
        <form aria-label="Create follow-up" onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <Field label="Product" htmlFor="followup-product" hint={metric.featureId ? 'Feature metrics stay with their product.' : undefined}>
              <select id="followup-product" value={productId} disabled={pending || Boolean(metric.featureId)} onChange={(e) => setProductId(e.target.value)} className={selectClass}>
                <option value="">No product · standalone task</option>
                {productOptions.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
              </select>
            </Field>
            <Field label="Follow-up title" htmlFor="followup-title">
              <input id="followup-title" value={title} disabled={pending} onChange={(e) => setTitle(e.target.value)} className={inputClass} />
            </Field>
            <Field label="Owner" htmlFor="followup-owner">
              <select id="followup-owner" value={ownerId} disabled={pending} onChange={(e) => setOwnerId(e.target.value)} className={selectClass}>
                {ownerOptions.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
              </select>
            </Field>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button type="submit" size="sm" disabled={pending}>{pending ? 'Saving…' : 'Create follow-up'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
