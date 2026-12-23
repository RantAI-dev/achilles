import React, { useState } from 'react';
import { Box, ExternalLink } from 'lucide-react';
import { canManageProject } from '../../../../lib/permissions';
import { useAchilles } from '../../../../store/AchillesContext';
import { formatDate } from '../dates';
import { activeDeliverables, isItemDone } from '../items';
import { useWorkPrefs } from '../../registryWork/useWorkPrefs';
import { WorkStatusBadge } from '../../registryWork/Visuals';
import { updateScopeBrief } from '../controls';
import { linkedProductKeys } from '../permissions';
import {
  Badge,
  ButtonRow,
  EmptyState,
  Field,
  FormError,
  GhostButton,
  PrimaryButton,
  ProgressBar,
  ReadOnlyNote,
  SecondaryButton,
  SectionHeading,
  SurfaceSection,
  inputClass,
  textareaClass,
} from './shared';
import type { ProjectTabProps } from './context';

export const ProjectScopeTab: React.FC<ProjectTabProps> = (tab) => {
  const { customTypes } = useWorkPrefs().state;
  const {
    props,
    project,
    allItems,
    delivery,
    access,
    current,
    orgTeams,
    commit,
    health,
  } = tab;
  const { updateProject } = useAchilles();
  const editable = access.canManage && delivery.status === 'active';
  const linkedKeys = linkedProductKeys(props.teams, project.id);
  const productContexts = props.teams.contexts.filter((context) => context.key.startsWith('product:'));
  const brief = delivery.scope.brief ?? project.description;
  const deliverables = activeDeliverables(allItems, project.id);

  const [editing, setEditing] = useState(false);
  const [draftBrief, setDraftBrief] = useState(brief);
  const [draftReason, setDraftReason] = useState('');
  const [selected, setSelected] = useState<string[]>(linkedKeys);
  const [error, setError] = useState('');
  const [briefError, setBriefError] = useState('');

  const startEdit = () => {
    setDraftBrief(brief);
    setDraftReason('');
    setSelected(linkedKeys);
    setError('');
    setBriefError('');
    setEditing(true);
  };

  const toggleProduct = (key: string) =>
    setSelected((currentKeys) =>
      currentKeys.includes(key)
        ? currentKeys.filter((candidate) => candidate !== key)
        : [...currentKeys, key]
    );

  const saveScope = (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setBriefError('');
    if (!editable) {
      setError('This project is read-only.');
      return;
    }
    if (draftBrief.trim().length > 1000) {
      setBriefError('Keep the scope brief under 1000 characters.');
      return;
    }
    const failures: string[] = [];
    for (const context of productContexts) {
      const key = context.key as `product:${string}`;
      const existing = props.teams.productProjects(key);
      const had = existing.includes(project.id);
      const want = selected.includes(key);
      if (had === want) continue;
      if (want && context.archived) {
        failures.push(`${context.name}: Archived products cannot be linked.`);
        continue;
      }
      const nextIds = want
        ? [...new Set([...existing, project.id])]
        : existing.filter((id) => id !== project.id);
      const failure = props.teams.updateProductProjects(key, nextIds);
      if (failure) failures.push(`${context.name}: ${failure}`);
    }
    if (failures.length) {
      setError(`Product links were not saved. ${failures.join(' ')}`);
      return;
    }
    const result = updateScopeBrief(delivery, draftBrief, current.id, draftReason);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    commit(() => result.value);
    if (canManageProject(current, project, orgTeams) && draftBrief.trim() !== project.description) {
      updateProject(project.id, { description: draftBrief.trim() });
    }
    setEditing(false);
  };

  return (
    <div className="space-y-2">
      <SurfaceSection>
        <SectionHeading
          aside={
            editable && !editing ? (
              <GhostButton onClick={startEdit}>Edit scope</GhostButton>
            ) : undefined
          }
        >
          Scope brief
        </SectionHeading>
        {editing && editable ? (
          <form onSubmit={saveScope} className="space-y-4 rounded-lg border border-border p-3" noValidate>
            <FormError>{error}</FormError>
            <Field label="Scope brief" htmlFor="scope-brief" error={briefError}>
              <textarea
                id="scope-brief"
                className={textareaClass}
                value={draftBrief}
                maxLength={1000}
                onChange={(event) => setDraftBrief(event.target.value)}
              />
            </Field>
            <Field label="Reason for change" htmlFor="scope-reason" hint="Recorded in the project change log.">
              <input
                id="scope-reason"
                className={inputClass}
                value={draftReason}
                maxLength={200}
                placeholder="Why is the scope changing?"
                onChange={(event) => setDraftReason(event.target.value)}
              />
            </Field>
            <fieldset className="space-y-2">
              <legend className="text-xs font-medium text-fg-2">Product links</legend>
              <p className="text-xs text-fg-3">
                Leave empty for an independent project. Unlinking preserves item-level links and release history.
              </p>
              {productContexts.length === 0 ? (
                <p className="text-xs text-fg-3">No products are available.</p>
              ) : (
                <div className="grid gap-2 sm:grid-cols-2">
                  {productContexts.map((context) => {
                    const key = context.key as `product:${string}`;
                    const checked = selected.includes(key);
                    const locked = context.archived && !linkedKeys.includes(key);
                    return (
                      <label
                        key={context.key}
                        className={
                          locked
                            ? 'flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-fg-3'
                            : 'flex cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-foreground hover:bg-hover'
                        }
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={locked}
                          onChange={() => toggleProduct(context.key)}
                          className="h-4 w-4 accent-[var(--primary)]"
                        />
                        <span className="min-w-0 flex-1 truncate">{context.name}</span>
                        {context.archived && <Badge tone="gray">Archived</Badge>}
                      </label>
                    );
                  })}
                </div>
              )}
            </fieldset>
            <ButtonRow>
              <PrimaryButton type="submit">Save scope</PrimaryButton>
              <SecondaryButton type="button" onClick={() => setEditing(false)}>
                Cancel
              </SecondaryButton>
            </ButtonRow>
          </form>
        ) : (
          <>
            <p className="text-sm leading-relaxed text-fg-2">{brief || 'Scope to be confirmed.'}</p>
            {!editable && (
              <ReadOnlyNote>
                {delivery.status === 'archived'
                  ? 'Archived projects are read-only.'
                  : delivery.status === 'accepted'
                    ? 'Accepted projects keep their scope as a read-only record.'
                    : 'You can read this scope but only the project lead can edit it.'}
              </ReadOnlyNote>
            )}
          </>
        )}
      </SurfaceSection>

      <SurfaceSection>
        <SectionHeading>Product contributions</SectionHeading>
        {linkedKeys.length === 0 ? (
          <EmptyState>This project stands alone. No products are linked.</EmptyState>
        ) : (
          <div className="divide-y divide-border border-y border-border">
            {linkedKeys.map((key) => {
              const context = productContexts.find((candidate) => candidate.key === key);
              return (
                <div key={key} className="flex flex-wrap items-center gap-3 py-2.5">
                  <Box className="h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                    {context?.name ?? key.slice('product:'.length)}
                  </span>
                  <span className="text-xs text-fg-3">
                    All current and future project work · {deliverables.length} linked deliverable{deliverables.length === 1 ? '' : 's'}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      props.open({ kind: 'product', id: key.slice('product:'.length), tab: 'overview' })
                    }
                    className="inline-flex items-center gap-1 text-xs text-fg-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    Open product
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </SurfaceSection>

      <SurfaceSection>
        <SectionHeading aside={<ProgressBar done={health.progress.done} total={health.progress.total} />}>
          Deliverables in scope
        </SectionHeading>
        {deliverables.length === 0 ? (
          <EmptyState>No deliverables yet.</EmptyState>
        ) : (
          <ul className="divide-y divide-border border-y border-border">
            {deliverables.map((item) => {
              const done = isItemDone(item, delivery);
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => props.open({ kind: 'item', id: item.id })}
                    className="grid w-full grid-cols-[72px_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2 text-left md:grid-cols-[72px_minmax(0,1fr)_88px_124px] hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <span className="text-xs tabular-nums text-fg-3">{item.key ?? '—'}</span>
                    <span className={done ? 'truncate text-sm text-fg-3 line-through' : 'truncate text-sm text-foreground'}>
                      {item.title}
                    </span>
                    <span className="text-xs tabular-nums text-fg-3 max-md:hidden">{formatDate(item.dueDate)}</span>
                    <WorkStatusBadge item={done ? { ...item, status: 'done' } : item} customTypes={customTypes} className="justify-self-start" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </SurfaceSection>
    </div>
  );
};
