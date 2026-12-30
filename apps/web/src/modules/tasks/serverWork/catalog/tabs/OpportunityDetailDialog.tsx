import { useEffect, useMemo, useState } from 'react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../../api/errors';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';
import type { Opportunity } from '../client';
import {
  useCatalogApi,
  useFeaturesQuery,
  useIdempotencyKey,
  useOpportunityEvidenceQuery,
  useProductWorkQuery,
  useProjectsQuery,
} from '../data';
import { countOf } from '../../items/labels';
import type { ServerNavigation } from '../../contract';
import { canManageProductCandidate, findUser, useDirectoryIdentity } from '../../contexts/identity';
import {
  Badge,
  CheckboxRow,
  ErrorState,
  Field,
  InlineAlert,
  KeyValue,
  LoadingState,
  PRIORITY_LABEL,
  PRIORITY_TONE,
  ReadOnlyNotice,
  StatusNote,
  dialogContentClass,
  formatTimestamp,
  inputClass,
  selectClass,
  textareaClass,
  type Tone,
} from '../ui';
import { useNameLabel } from '../../unknownName';

const STAGE_META: Record<string, { label: string; tone: Tone }> = {
  discovery: { label: 'Discovery', tone: 'purple' },
  in_delivery: { label: 'In delivery', tone: 'blue' },
  needs_relink: { label: 'Needs relink', tone: 'orange' },
  released: { label: 'Released', tone: 'green' },
  deferred: { label: 'Deferred', tone: 'gray' },
  archived: { label: 'Archived', tone: 'gray' },
};

const EVIDENCE_KINDS = ['manual', 'chat', 'mail', 'meeting', 'doc', 'wiki', 'base', 'support'];

export function OpportunityDetailDialog({
  product,
  opportunity,
  open,
  onClose,
}: {
  product: WorkProduct;
  opportunity: Opportunity;
  open: ServerNavigation['open'];
  onClose: () => void;
}) {
  const { catalog, invalidate } = useCatalogApi();
  const { currentUser, users, isGuest } = useDirectoryIdentity();
  const nameLabel = useNameLabel();
  const featuresQuery = useFeaturesQuery(product.id, false);
  const projectsQuery = useProjectsQuery();
  const workQuery = useProductWorkQuery(product.id);
  const evidenceQuery = useOpportunityEvidenceQuery(opportunity.id);
  const features = featuresQuery.data ?? [];
  const projects = projectsQuery.data ?? [];
  const work = workQuery.data ?? [];

  const [current, setCurrent] = useState(opportunity);
  const [version, setVersion] = useState(opportunity.version);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [pending, setPending] = useState<string | null>(null);

  const [priority, setPriority] = useState(opportunity.priority);
  const [horizon, setHorizon] = useState(opportunity.horizon);
  const [rank, setRank] = useState(String(opportunity.rank));
  const [stage, setStage] = useState(opportunity.stage);
  const [stageReason, setStageReason] = useState(opportunity.stageReason);
  const [featureIds, setFeatureIds] = useState<string[]>(opportunity.featureIds);
  const [projectIds, setProjectIds] = useState<string[]>(opportunity.projectIds);
  const [requiredItemIds, setRequiredItemIds] = useState<string[]>(opportunity.requiredItemIds);
  const [ensureLinks, setEnsureLinks] = useState(false);

  const [sourceKind, setSourceKind] = useState('manual');
  const [sourceId, setSourceId] = useState('');
  const [senderLabel, setSenderLabel] = useState('');
  const [summary, setSummary] = useState('');
  const evidenceKeys = useIdempotencyKey();

  useEffect(() => {
    setCurrent(opportunity);
    setVersion(opportunity.version);
  }, [opportunity.id]); // Held from opening: a later read was not reviewed.

  const canManage = !isGuest && !product.isArchived && canManageProductCandidate(currentUser, product);
  const canContribute = !isGuest && !product.isArchived;
  const canEdit = canContribute && (canManage || current.ownerId === currentUser.id);
  const locked = current.stage === 'released';

  const featureName = useMemo(() => new Map(features.map((entry) => [entry.id, entry.name])), [features]);
  const projectName = useMemo(() => new Map(projects.map((entry) => [entry.id, entry.name])), [projects]);
  const workById = useMemo(() => new Map(work.map((item) => [item.id, item])), [work]);
  const stageMeta = STAGE_META[current.stage] ?? { label: current.stage, tone: 'gray' as Tone };

  const beginEdit = () => {
    setPriority(current.priority);
    setHorizon(current.horizon);
    setRank(String(current.rank));
    setStage(current.stage);
    setStageReason(current.stageReason);
    setFeatureIds([...current.featureIds]);
    setProjectIds([...current.projectIds]);
    setRequiredItemIds([...current.requiredItemIds]);
    setEnsureLinks(false);
    setError(null);
    setStatus(null);
    setEditing(true);
  };

  const toggle = (list: string[], set: (value: string[]) => void, id: string, checked: boolean) =>
    set(checked ? [...new Set([...list, id])] : list.filter((value) => value !== id));

  const saveOpportunity = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const numericRank = Number(rank);
    if (!Number.isFinite(numericRank)) {
      setError('Rank must be a number.');
      return;
    }
    const body = {
      expectedVersion: version,
      priority,
      horizon,
      rank: Math.trunc(numericRank),
      ...(locked ? {} : { stage, requiredItemIds }),
      stageReason: stageReason.trim(),
      featureIds,
      projectIds,
      ...(locked ? {} : { ensureDirectProductLinks: ensureLinks }),
    };
    setError(null);
    setStatus(null);
    setPending('edit');
    try {
      const updated = await catalog.updateOpportunity(current.id, body);
      setCurrent(updated);
      setVersion(updated.version);
      void invalidate();
      setEditing(false);
      setStatus('Opportunity updated.');
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        try {
          const latest = await catalog.getOpportunity(current.id);
          setCurrent(latest);
          setVersion(latest.version);
          void invalidate();
          setError('This opportunity changed. The latest version is loaded; review your draft and save again.');
        } catch (refreshErr) {
          setError(formatUserFacingError(refreshErr, 'The latest opportunity could not be loaded. Retry.'));
        }
      } else {
        setError(formatUserFacingError(err, 'The opportunity could not be saved. Try again.'));
      }
    } finally {
      setPending(null);
    }
  };

  const saveEvidence = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    if (!summary.trim()) {
      setError('Enter a short evidence summary.');
      return;
    }
    if (sourceKind !== 'manual' && !sourceId.trim()) {
      setError('Enter the source ID for this signal.');
      return;
    }
    const body = {
      sourceKind,
      ...(sourceId.trim() ? { sourceId: sourceId.trim() } : {}),
      senderLabel: senderLabel.trim(),
      summary: summary.trim(),
    };
    setError(null);
    setStatus(null);
    setPending('evidence');
    try {
      await catalog.addOpportunityEvidence(current.id, body, evidenceKeys.keyFor(body));
      evidenceKeys.reset();
      void invalidate();
      setSummary('');
      setSourceId('');
      setSenderLabel('');
      setEvidenceOpen(false);
      setStatus('Evidence recorded.');
    } catch (err) {
      setError(
        isApiError(err, 'conflict')
          ? 'This signal is already recorded for the opportunity.'
          : formatUserFacingError(err, 'The evidence could not be recorded. Try again.'),
      );
    } finally {
      setPending(null);
    }
  };

  const evidence = evidenceQuery.data ?? [];

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title="Feedback"
        description={`${product.name} · ${countOf(current.evidenceCount, 'signal')}`}
        className={dialogContentClass}
      >
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="space-y-4 px-5 py-4">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone={stageMeta.tone}>{stageMeta.label}</Badge>
              <Badge tone={PRIORITY_TONE[current.priority] ?? 'gray'}>{PRIORITY_LABEL[current.priority] ?? current.priority}</Badge>
              <Badge tone="blue">{current.horizon === 'now' ? 'Now' : current.horizon === 'later' ? 'Later' : 'Next'}</Badge>
              {current.stage === 'needs_relink' && <Badge tone="orange">Needs relink</Badge>}
            </div>
            <InlineAlert>{error}</InlineAlert>
            {status && <StatusNote>{status}</StatusNote>}
            {product.isArchived ? (
              <ReadOnlyNotice>Archived. This opportunity stays readable but cannot be changed.</ReadOnlyNotice>
            ) : !canEdit && !canContribute ? (
              <ReadOnlyNotice>View only. Ask a contributor to update this feedback.</ReadOnlyNotice>
            ) : null}

            <div>
              <h3 className="break-words text-base font-semibold text-foreground">{current.problem}</h3>
              {current.evidenceContext && (
                <p className="mt-1 whitespace-pre-wrap text-[13px] text-fg-2">{current.evidenceContext}</p>
              )}
              {current.sourceSummary && <p className="mt-1 text-xs text-fg-3">Source: {current.sourceSummary}</p>}
            </div>

            <dl className="rounded-lg border border-border px-3 py-1">
              <KeyValue label="Owner">{nameLabel(current.ownerId, findUser(users, current.ownerId)?.name)}</KeyValue>
              {current.rank > 0 && <KeyValue label="Rank">{current.rank}</KeyValue>}
              <KeyValue label="Features">
                {current.featureIds.length === 0
                  ? 'None'
                  : current.featureIds.map((id) => featureName.get(id) ?? 'Linked feature').join(', ')}
              </KeyValue>
              <KeyValue label="Projects">
                {current.projectIds.length === 0 ? (
                  'None'
                ) : (
                  <span className="flex flex-wrap justify-end gap-1">
                    {current.projectIds.map((id) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => open({ kind: 'project', id, tab: 'overview' })}
                        className="text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        {projectName.get(id) ?? 'Linked project'}
                      </button>
                    ))}
                  </span>
                )}
              </KeyValue>
              <KeyValue label="Required work">
                {current.requiredItemIds.length === 0 ? (
                  'None'
                ) : (
                  <span className="flex flex-wrap justify-end gap-1">
                    {current.requiredItemIds.map((id) => {
                      const item = workById.get(id);
                      return (
                        <button
                          key={id}
                          type="button"
                          onClick={() => open({ kind: 'item', id })}
                          className="text-left text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                        >
                          {item ? `${item.key} · ${item.title}` : 'Linked work item'}
                        </button>
                      );
                    })}
                  </span>
                )}
              </KeyValue>
              {current.resolvedReleaseId && (
                <KeyValue label="Resolved in">
                  <button
                    type="button"
                    onClick={() => open({ kind: 'product', id: product.id, tab: 'releases' })}
                    className="text-link hover:underline"
                  >
                    {countOf(current.contributingReleaseIds.length, 'release')}
                  </button>
                </KeyValue>
              )}
              {current.contributingReleaseIds.length > 0 && !current.resolvedReleaseId && (
                <KeyValue label="Partial deliveries">{countOf(current.contributingReleaseIds.length, 'release')}</KeyValue>
              )}
            </dl>

            <section aria-label="Opportunity evidence" className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-foreground">
                  Evidence <span className="font-normal tabular-nums text-fg-3">{current.evidenceCount}</span>
                </h3>
                {canContribute && (
                  <Button type="button" size="sm" variant="outline" onClick={() => setEvidenceOpen((value) => !value)}>
                    {evidenceOpen ? 'Cancel evidence' : 'Add evidence'}
                  </Button>
                )}
              </div>
              {evidenceOpen && (
                <form aria-label="Add evidence" onSubmit={saveEvidence} className="space-y-3 rounded-md border border-border p-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Signal source" htmlFor="evidence-source-kind">
                      <select id="evidence-source-kind" value={sourceKind} disabled={Boolean(pending)} onChange={(e) => setSourceKind(e.target.value)} className={selectClass}>
                        {EVIDENCE_KINDS.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
                      </select>
                    </Field>
                    <Field label="Source ID" htmlFor="evidence-source-id" hint={sourceKind === 'manual' ? 'Optional for manual notes.' : 'Required for linked sources.'}>
                      <input id="evidence-source-id" value={sourceId} disabled={Boolean(pending)} onChange={(e) => setSourceId(e.target.value)} className={inputClass} />
                    </Field>
                  </div>
                  <Field label="Sender or source label" htmlFor="evidence-sender">
                    <input id="evidence-sender" value={senderLabel} disabled={Boolean(pending)} onChange={(e) => setSenderLabel(e.target.value)} className={inputClass} />
                  </Field>
                  <Field label="Summary" htmlFor="evidence-summary">
                    <textarea id="evidence-summary" value={summary} disabled={Boolean(pending)} onChange={(e) => setSummary(e.target.value)} className={textareaClass} />
                  </Field>
                  <div className="flex justify-end">
                    <Button type="submit" size="sm" disabled={Boolean(pending)}>
                      {pending === 'evidence' ? 'Saving…' : 'Save evidence'}
                    </Button>
                  </div>
                </form>
              )}
              {evidenceQuery.isPending && <LoadingState label="Loading evidence…" className="py-2" />}
              {evidenceQuery.isError && (
                <ErrorState error={evidenceQuery.error} fallback="Evidence could not be loaded." onRetry={() => void evidenceQuery.refetch()} />
              )}
              {evidenceQuery.isSuccess && evidence.length === 0 && (
                <p className="text-sm text-fg-2">No evidence captured yet.</p>
              )}
              {evidenceQuery.isSuccess && evidence.length > 0 && (
                <ul className="space-y-2">
                  {evidence.map((row) => (
                    <li key={row.id} className="rounded-md border border-border p-2.5">
                      <p className="whitespace-pre-wrap text-[13px] text-foreground">{row.summary}</p>
                      <p className="mt-1 text-[11px] text-fg-3">
                        {row.sourceKind}{row.sourceId ? ` / ${row.sourceId}` : ''}
                        {row.senderLabel ? ` · ${row.senderLabel}` : ''} · {formatTimestamp(row.recordedAt)}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {canEdit && (
              <section aria-label="Opportunity prioritization" className="space-y-3 border-t border-border pt-4">
                {!editing ? (
                  <Button type="button" size="sm" variant="outline" onClick={beginEdit}>
                    Prioritize and link
                  </Button>
                ) : (
                  <form aria-label="Prioritize and link" onSubmit={saveOpportunity} className="space-y-3">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label="Priority" htmlFor="opportunity-edit-priority">
                        <select id="opportunity-edit-priority" value={priority} disabled={Boolean(pending)} onChange={(e) => setPriority(e.target.value)} className={selectClass}>
                          {Object.entries(PRIORITY_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                        </select>
                      </Field>
                      <Field label="Roadmap horizon" htmlFor="opportunity-edit-horizon">
                        <select id="opportunity-edit-horizon" value={horizon} disabled={Boolean(pending)} onChange={(e) => setHorizon(e.target.value)} className={selectClass}>
                          <option value="now">Now</option>
                          <option value="next">Next</option>
                          <option value="later">Later</option>
                        </select>
                      </Field>
                      <Field label="Rank" htmlFor="opportunity-edit-rank">
                        <input id="opportunity-edit-rank" type="number" value={rank} disabled={Boolean(pending)} onChange={(e) => setRank(e.target.value)} className={inputClass} />
                      </Field>
                      <Field label="Stage" htmlFor="opportunity-edit-stage" hint={locked ? 'Released scope is locked.' : undefined}>
                        <select id="opportunity-edit-stage" value={stage} disabled={Boolean(pending) || locked} onChange={(e) => setStage(e.target.value)} className={selectClass}>
                          {['discovery', 'in_delivery', 'deferred', 'archived'].map((value) => (
                            <option key={value} value={value}>{STAGE_META[value]?.label ?? value}</option>
                          ))}
                          {!['discovery', 'in_delivery', 'deferred', 'archived'].includes(stage) && (
                            <option value={stage}>{STAGE_META[stage]?.label ?? stage}</option>
                          )}
                        </select>
                      </Field>
                    </div>
                    <Field label="Stage reason" htmlFor="opportunity-edit-reason" hint="Explain deferral or scope changes.">
                      <input id="opportunity-edit-reason" value={stageReason} disabled={Boolean(pending)} onChange={(e) => setStageReason(e.target.value)} className={inputClass} />
                    </Field>

                    <fieldset className="space-y-1 rounded-md border border-border p-2">
                      <legend className="px-1 text-xs font-medium text-fg-2">Features</legend>
                      {features.length === 0 ? (
                        <p className="px-2 py-1 text-xs text-fg-3">No features available.</p>
                      ) : (
                        <div className="max-h-28 overflow-y-auto">
                          {features.slice().sort((a, b) => a.name.localeCompare(b.name)).map((feature) => (
                            <CheckboxRow
                              key={feature.id}
                              id={`opportunity-edit-feature-${feature.id}`}
                              checked={featureIds.includes(feature.id)}
                              disabled={Boolean(pending)}
                              onChange={(checked) => toggle(featureIds, setFeatureIds, feature.id, checked)}
                            >
                              {feature.name}
                            </CheckboxRow>
                          ))}
                        </div>
                      )}
                    </fieldset>

                    <fieldset className="space-y-1 rounded-md border border-border p-2">
                      <legend className="px-1 text-xs font-medium text-fg-2">Projects</legend>
                      {projects.filter((project) => project.state !== 'archived').length === 0 ? (
                        <p className="px-2 py-1 text-xs text-fg-3">No active projects available.</p>
                      ) : (
                        <div className="max-h-28 overflow-y-auto">
                          {projects.filter((project) => project.state !== 'archived').slice().sort((a, b) => a.name.localeCompare(b.name)).map((project) => (
                            <CheckboxRow
                              key={project.id}
                              id={`opportunity-edit-project-${project.id}`}
                              checked={projectIds.includes(project.id)}
                              disabled={Boolean(pending)}
                              onChange={(checked) => toggle(projectIds, setProjectIds, project.id, checked)}
                            >
                              {project.name}
                            </CheckboxRow>
                          ))}
                        </div>
                      )}
                    </fieldset>

                    <fieldset className="space-y-1 rounded-md border border-border p-2">
                      <legend className="px-1 text-xs font-medium text-fg-2">Work that must ship</legend>
                      {locked && <p className="px-2 py-1 text-[11px] text-fg-3">Locked after release.</p>}
                      {work.length === 0 ? (
                        <p className="px-2 py-1 text-xs text-fg-3">No visible product work.</p>
                      ) : (
                        <div className="max-h-32 overflow-y-auto">
                          {work.slice().sort((a, b) => a.key.localeCompare(b.key)).map((item) => (
                            <CheckboxRow
                              key={item.id}
                              id={`opportunity-edit-item-${item.id}`}
                              checked={requiredItemIds.includes(item.id)}
                              disabled={Boolean(pending) || locked}
                              onChange={(checked) => toggle(requiredItemIds, setRequiredItemIds, item.id, checked)}
                            >
                              <span className="block truncate"><span className="mr-1.5 text-xs tabular-nums text-fg-3">{item.key}</span>{item.title}</span>
                            </CheckboxRow>
                          ))}
                        </div>
                      )}
                      {!locked && (
                        <label className="flex items-start gap-2 px-2 py-1 text-xs text-fg-2">
                          <input
                            type="checkbox"
                            checked={ensureLinks}
                            disabled={Boolean(pending)}
                            onChange={(e) => setEnsureLinks(e.target.checked)}
                            className="mt-0.5 h-4 w-4 accent-primary"
                          />
                          Add direct product links for selected work outside this product
                        </label>
                      )}
                    </fieldset>

                    <div className="flex flex-wrap justify-end gap-2">
                      <Button type="button" variant="ghost" size="sm" disabled={Boolean(pending)} onClick={() => setEditing(false)}>Cancel</Button>
                      <Button type="submit" size="sm" disabled={Boolean(pending)}>
                        {pending === 'edit' ? 'Saving…' : 'Save prioritization'}
                      </Button>
                    </div>
                  </form>
                )}
              </section>
            )}
            {canContribute && !canEdit && (
              <p className="text-xs text-fg-3" role="status">
                You can add evidence. Only the product manager or opportunity owner can prioritize or change links.
              </p>
            )}
          </div>
        </div>
        <div className="flex justify-end border-t border-border px-5 py-3">
          <Button type="button" variant="ghost" size="sm" disabled={Boolean(pending)} onClick={onClose}>Close</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
