import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../../api/errors';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';
import type { Opportunity } from '../client';
import {
  useCatalogApi,
  useFeaturesQuery,
  useIdempotencyKey,
  useProductWorkQuery,
  useProjectsQuery,
} from '../data';
import { useDirectoryIdentity } from '../../contexts/identity';
import {
  CheckboxRow,
  Field,
  InlineAlert,
  PRIORITY_LABEL,
  dialogContentClass,
  inputClass,
  selectClass,
  textareaClass,
} from '../ui';

export function OpportunityCreateDialog({
  product,
  onClose,
  onCreated,
}: {
  product: WorkProduct;
  onClose: () => void;
  onCreated: (opportunity: Opportunity) => void;
}) {
  const { catalog, invalidate } = useCatalogApi();
  const { currentUser, activeUsers } = useDirectoryIdentity();
  const keys = useIdempotencyKey();
  const featuresQuery = useFeaturesQuery(product.id, false);
  const workQuery = useProductWorkQuery(product.id);
  const projectsQuery = useProjectsQuery();
  const features = featuresQuery.data ?? [];
  const work = (workQuery.data ?? []).filter((item) => !item.isArchived);
  const projects = (projectsQuery.data ?? []).filter((project) => project.state !== 'archived');

  const [problem, setProblem] = useState('');
  const [evidenceContext, setEvidenceContext] = useState('');
  const [sourceSummary, setSourceSummary] = useState('');
  const [ownerId, setOwnerId] = useState(currentUser.id);
  const [priority, setPriority] = useState('medium');
  const [horizon, setHorizon] = useState('next');
  const [rank, setRank] = useState('0');
  const [featureIds, setFeatureIds] = useState<string[]>([]);
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [requiredItemIds, setRequiredItemIds] = useState<string[]>([]);
  const [ensureDirectProductLinks, setEnsureDirectProductLinks] = useState(false);
  const [itemSearch, setItemSearch] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const ownerOptions = activeUsers.some((user) => user.id === ownerId)
    ? activeUsers
    : [currentUser, ...activeUsers];
  const term = itemSearch.trim().toLowerCase();
  const shownWork = useMemo(
    () =>
      work
        .filter((item) => !term || item.key.toLowerCase().includes(term) || item.title.toLowerCase().includes(term))
        .slice()
        .sort((a, b) => a.key.localeCompare(b.key) || a.id.localeCompare(b.id)),
    [work, term],
  );
  const toggle = (list: string[], set: (value: string[]) => void, id: string, checked: boolean) =>
    set(checked ? [...new Set([...list, id])] : list.filter((value) => value !== id));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    if (!problem.trim()) {
      setError('Describe the customer problem.');
      return;
    }
    const numericRank = Number(rank);
    if (!Number.isFinite(numericRank)) {
      setError('Rank must be a number.');
      return;
    }
    const body = {
      problem: problem.trim(),
      evidenceContext: evidenceContext.trim(),
      sourceSummary: sourceSummary.trim(),
      ownerId,
      priority,
      horizon,
      rank: Math.trunc(numericRank),
      featureIds,
      projectIds,
      requiredItemIds,
      ensureDirectProductLinks,
    };
    setError(null);
    setPending(true);
    try {
      const created = await catalog.createOpportunity(product.id, body, keys.keyFor(body));
      keys.reset();
      void invalidate();
      onCreated(created);
    } catch (err) {
      setError(
        isApiError(err, 'conflict')
          ? 'One linked item or project no longer matches this product. Review the links and try again.'
          : formatUserFacingError(err, 'The feedback could not be saved. Try again.'),
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title="Add feedback"
        description="Capture a customer problem and its context. Signals stay separate from work delivery."
        className={dialogContentClass}
      >
        <form aria-label="Add feedback" onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <Field label="Customer problem" htmlFor="opportunity-problem">
              <textarea id="opportunity-problem" value={problem} disabled={pending} onChange={(e) => setProblem(e.target.value)} className={textareaClass} />
            </Field>
            <Field label="Evidence context" htmlFor="opportunity-evidence-context">
              <textarea id="opportunity-evidence-context" value={evidenceContext} disabled={pending} onChange={(e) => setEvidenceContext(e.target.value)} className={textareaClass} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Source summary" htmlFor="opportunity-source-summary">
                <input id="opportunity-source-summary" value={sourceSummary} disabled={pending} onChange={(e) => setSourceSummary(e.target.value)} className={inputClass} />
              </Field>
              <Field label="Owner" htmlFor="opportunity-owner">
                <select id="opportunity-owner" value={ownerId} disabled={pending} onChange={(e) => setOwnerId(e.target.value)} className={selectClass}>
                  {ownerOptions.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
                </select>
              </Field>
              <Field label="Priority" htmlFor="opportunity-priority">
                <select id="opportunity-priority" value={priority} disabled={pending} onChange={(e) => setPriority(e.target.value)} className={selectClass}>
                  {Object.entries(PRIORITY_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </Field>
              <Field label="Roadmap horizon" htmlFor="opportunity-horizon">
                <select id="opportunity-horizon" value={horizon} disabled={pending} onChange={(e) => setHorizon(e.target.value)} className={selectClass}>
                  <option value="now">Now</option>
                  <option value="next">Next</option>
                  <option value="later">Later</option>
                </select>
              </Field>
              <Field label="Rank" htmlFor="opportunity-rank">
                <input id="opportunity-rank" type="number" value={rank} disabled={pending} onChange={(e) => setRank(e.target.value)} className={inputClass} />
              </Field>
            </div>

            <fieldset className="space-y-1 rounded-md border border-border p-2">
              <legend className="px-1 text-xs font-medium text-fg-2">Features</legend>
              {featuresQuery.isError ? (
                <p role="alert" className="px-2 py-1 text-xs text-destructive">Features could not be loaded.</p>
              ) : features.length === 0 ? (
                <p className="px-2 py-1 text-xs text-fg-3">No features available.</p>
              ) : (
                <div className="max-h-32 overflow-y-auto">
                  {features.slice().sort((a, b) => a.name.localeCompare(b.name)).map((feature) => (
                    <CheckboxRow
                      key={feature.id}
                      id={`opportunity-feature-${feature.id}`}
                      checked={featureIds.includes(feature.id)}
                      disabled={pending}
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
              {projects.length === 0 ? (
                <p className="px-2 py-1 text-xs text-fg-3">No active projects available.</p>
              ) : (
                <div className="max-h-32 overflow-y-auto">
                  {projects.slice().sort((a, b) => a.name.localeCompare(b.name)).map((project) => (
                    <CheckboxRow
                      key={project.id}
                      id={`opportunity-project-${project.id}`}
                      checked={projectIds.includes(project.id)}
                      disabled={pending}
                      onChange={(checked) => toggle(projectIds, setProjectIds, project.id, checked)}
                    >
                      <span className="block truncate">{project.name}</span>
                      <span className="block text-[11px] text-fg-3">{project.key}</span>
                    </CheckboxRow>
                  ))}
                </div>
              )}
            </fieldset>

            <fieldset className="space-y-2 rounded-md border border-border p-2">
              <legend className="px-1 text-xs font-medium text-fg-2">Work that must ship</legend>
              <label className="relative block px-1">
                <Search className="pointer-events-none absolute left-3.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" aria-hidden="true" />
                <input
                  type="search"
                  value={itemSearch}
                  aria-label="Search work items"
                  placeholder="Search key or title"
                  disabled={pending}
                  onChange={(e) => setItemSearch(e.target.value)}
                  className={`${inputClass} pl-8`}
                />
              </label>
              {workQuery.isError ? (
                <p role="alert" className="px-2 py-1 text-xs text-destructive">Product work could not be loaded.</p>
              ) : workQuery.isPending ? (
                <p className="px-2 py-1 text-xs text-fg-3">Loading product work…</p>
              ) : shownWork.length === 0 ? (
                <p className="px-2 py-1 text-xs text-fg-3">No matching product work.</p>
              ) : (
                <div className="max-h-40 overflow-y-auto">
                  {shownWork.map((item) => (
                    <CheckboxRow
                      key={item.id}
                      id={`opportunity-item-${item.id}`}
                      checked={requiredItemIds.includes(item.id)}
                      disabled={pending}
                      onChange={(checked) => toggle(requiredItemIds, setRequiredItemIds, item.id, checked)}
                    >
                      <span className="block truncate"><span className="mr-1.5 text-xs tabular-nums text-fg-3">{item.key}</span>{item.title}</span>
                      <span className="block text-[11px] text-fg-3">{item.category}</span>
                    </CheckboxRow>
                  ))}
                </div>
              )}
              <label className="flex items-start gap-2 px-2 py-1 text-xs text-fg-2">
                <input
                  type="checkbox"
                  checked={ensureDirectProductLinks}
                  disabled={pending}
                  onChange={(e) => setEnsureDirectProductLinks(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-primary"
                />
                Add a direct product link for selected work that has no product path yet
              </label>
            </fieldset>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button type="submit" size="sm" disabled={pending}>{pending ? 'Saving…' : 'Save feedback'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
