import React, { useState } from 'react';
import { useDemoWorkNotifier } from '../../registryWork/demoWorkNotify';
import { Button } from '../../../../components/ui/button';
import { Checkbox } from '../../../../components/ui/checkbox';
import type { Opportunity } from '../model/types';
import { OPPORTUNITY_STAGES, PRIORITIES } from '../model/types';
import { itemsNeedingDirectApproval } from '../model/discovery';
import { useProductWorkStore } from '../store';
import {
  CheckField,
  SelectField,
  TextField,
} from '../ui/shared';
import type { TabBase } from '../ui/types';
import { countOf } from '../../serverWork/items/labels';

export const PriorityForm: React.FC<
  TabBase & {
    opportunity: Opportunity;
    onDone: () => void;
    onError: (message: string) => void;
  }
> = ({
  opportunity,
  onDone,
  onError,
  productKey,
  workspace,
  teams,
  items,
  projects,
  currentUser,
  viewerId,
  clock,
}) => {
  const [stage, setStage] = useState(opportunity.stage);
  const [priority, setPriority] = useState(opportunity.priority);
  const [rank, setRank] = useState(String(opportunity.rank));
  const [targetDate, setTargetDate] = useState(opportunity.targetDate ?? '');
  const [reason, setReason] = useState('');
  const [featureIds, setFeatureIds] = useState<string[]>(opportunity.featureIds);
  const [projectIds, setProjectIds] = useState<string[]>(
    opportunity.projectIds.filter((id) => projects.some((project) => project.id === id))
  );
  const [itemIds, setItemIds] = useState<string[]>(
    opportunity.itemIds.filter((id) => items.some((item) => item.id === id))
  );
  const [approveDirect, setApproveDirect] = useState(false);
  const visibleProjectIds = new Set(projects.map((project) => project.id));
  const hiddenProjectIds = opportunity.projectIds.filter((id) => !visibleProjectIds.has(id));
  const visibleFeatureIds = new Set(workspace.features.map((feature) => feature.id));
  const hiddenFeatureIds = opportunity.featureIds.filter((id) => !visibleFeatureIds.has(id));
  const selectedTasks = itemIds
    .map((id) => items.find((item) => item.id === id))
    .filter((item): item is NonNullable<typeof item> => !!item);
  const needingApproval = itemsNeedingDirectApproval(workspace, teams, productKey, selectedTasks);
  const candidateFeatures = workspace.features.filter(
    (feature) => feature.stage !== 'Retired' || featureIds.includes(feature.id)
  );
  const candidateItems = items.filter(
    (item) =>
      item.issueType !== 'epic' &&
      (!item.projectId || visibleProjectIds.has(item.projectId)) &&
      item.status !== 'triage'
  );
  const projectMap = new Map(projects.map((project) => [project.id, project]));

  const save = () => {
    if (stage !== opportunity.stage && !reason.trim()) {
      onError('Add a reason for changing the roadmap column.');
      return;
    }
    const store = useProductWorkStore.getState();
    const linkError = store.linkOpportunityItems(
      viewerId,
      productKey,
      opportunity.id,
      teams,
      items,
      itemIds,
      approveDirect,
      currentUser.id,
      clock
    );
    if (linkError) {
      onError(linkError);
      return;
    }
    const patch: Partial<Opportunity> = {
      stage,
      priority,
      targetDate: targetDate || undefined,
      featureIds: [...featureIds, ...hiddenFeatureIds],
      projectIds: [...projectIds, ...hiddenProjectIds],
      ...(stage !== opportunity.stage ? { stageReason: reason.trim() } : {}),
    };
    const editError = store.editOpportunity(
      viewerId,
      productKey,
      opportunity.id,
      patch,
      currentUser.id,
      clock
    );
    if (editError) {
      onError(editError);
      return;
    }
    const parsedRank = Math.max(1, Math.floor(Number(rank) || opportunity.rank));
    if (parsedRank !== opportunity.rank) {
      store.editOpportunity(
        viewerId,
        productKey,
        opportunity.id,
        { rank: parsedRank },
        currentUser.id,
        clock
      );
    }
    onDone();
  };

  return (
    <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
      <h3 className="text-[13px] font-semibold text-foreground">Prioritize and link</h3>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <SelectField
          label="Roadmap"
          value={stage}
          onChange={(value) => setStage(value as Opportunity['stage'])}
          options={OPPORTUNITY_STAGES.map((entry) => ({ value: entry, label: entry }))}
        />
        <SelectField
          label="Priority"
          value={priority}
          onChange={(value) => setPriority(value as Opportunity['priority'])}
          options={PRIORITIES.map((entry) => ({ value: entry, label: entry }))}
        />
        <TextField label="Rank in column" type="number" value={rank} onChange={setRank} min={1} />
        <TextField label="Target date" type="date" value={targetDate} onChange={setTargetDate} />
      </div>
      {stage !== opportunity.stage && (
        <TextField
          label="Reason for column change"
          value={reason}
          onChange={setReason}
          placeholder="Why is this priority changing?"
        />
      )}
      <div className="space-y-1">
        <p className="text-xs font-medium text-fg-2">Features</p>
        <div className="flex max-h-28 flex-wrap gap-2 overflow-y-auto">
          {candidateFeatures.map((feature) => (
            <label key={feature.id} className="inline-flex items-center gap-1.5 rounded border border-border px-2 py-1 text-xs">
              <Checkbox
                checked={featureIds.includes(feature.id)}
                onCheckedChange={() =>
                  setFeatureIds((current) =>
                    current.includes(feature.id)
                      ? current.filter((id) => id !== feature.id)
                      : [...current, feature.id]
                  )
                }
                aria-label={feature.name}
              />
              <span className="max-w-40 truncate">{feature.name}</span>
            </label>
          ))}
        </div>
      </div>
      <div className="space-y-1">
        <p className="text-xs font-medium text-fg-2">Planning projects</p>
        <div className="flex max-h-24 flex-wrap gap-2 overflow-y-auto">
          {projects
            .filter((project) => project.status !== 'archived')
            .map((project) => (
              <label key={project.id} className="inline-flex items-center gap-1.5 rounded border border-border px-2 py-1 text-xs">
                <Checkbox
                  checked={projectIds.includes(project.id)}
                  onCheckedChange={() =>
                    setProjectIds((current) =>
                      current.includes(project.id)
                        ? current.filter((id) => id !== project.id)
                        : [...current, project.id]
                    )
                  }
                  aria-label={project.name}
                />
                <span className="max-w-40 truncate">{project.name}</span>
              </label>
            ))}
        </div>
      </div>
      <div className="space-y-1">
        <p className="text-xs font-medium text-fg-2">Required delivery items</p>
        <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-border bg-background p-1.5">
          {candidateItems.map((item) => {
            const project = item.projectId ? projectMap.get(item.projectId) : undefined;
            return (
              <label key={item.id} htmlFor={`required-${item.id}`} className="flex cursor-pointer items-start gap-2 rounded px-1.5 py-1 text-xs hover:bg-hover/60">
                <Checkbox
                  id={`required-${item.id}`}
                  checked={itemIds.includes(item.id)}
                  onCheckedChange={() =>
                    setItemIds((current) =>
                      current.includes(item.id)
                        ? current.filter((id) => id !== item.id)
                        : [...current, item.id]
                    )
                  }
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-foreground">
                    {item.key ? `${item.key} · ` : ''}
                    {item.title}
                  </span>
                  <span className="block truncate text-[11px] text-muted-foreground">
                    {project?.name ?? 'No project'}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      </div>
      {needingApproval.length > 0 && (
        <CheckField
          label={`Approve adding a direct product link for ${countOf(needingApproval.length, 'item')} outside this product`}
          checked={approveDirect}
          onCheckedChange={setApproveDirect}
          hint="A project link or another product path can also provide membership; approval adds an explicit direct link without removing other reasons."
        />
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="button" size="sm" onClick={save}>
          Save changes
        </Button>
      </div>
    </div>
  );
};

export const NewWorkForm: React.FC<
  TabBase & {
    opportunity: Opportunity;
    onDone: () => void;
    onError: (message: string) => void;
  }
> = ({ opportunity, onDone, onError, productKey, workspace, projects, users, currentUser, addTask, viewerId, clock, productName }) => {
  const [title, setTitle] = useState(opportunity.title);
  const [projectId, setProjectId] = useState('');
  const [assigneeId, setAssigneeId] = useState(opportunity.ownerId || currentUser.id);
  const [dueDate, setDueDate] = useState(opportunity.targetDate ?? '');
  const [notes, setNotes] = useState(`Feedback: ${opportunity.title}\n${opportunity.problem}\nSource: ${opportunity.source}`);
  const notifier = useDemoWorkNotifier();
  const activeUsers = users.filter((user) => user.orgRole !== 'guest');
  const save = () => {
    if (!title.trim()) {
      onError('Enter a title for the new work item.');
      return;
    }
    const priorityMap: Record<Opportunity['priority'], 'low' | 'medium' | 'high' | 'urgent'> = {
      Low: 'low',
      Medium: 'medium',
      High: 'high',
      Urgent: 'urgent',
    };
    const id = addTask({
      title: title.trim(),
      issueType: 'task',
      priority: priorityMap[opportunity.priority],
      projectId: projectId || undefined,
      assigneeId,
      dueDate: dueDate || undefined,
      status: 'todo',
      notes,
      sourceType: 'personal',
      sourceLabel: `Product · ${productName}`,
      sourceModule: 'tasks',
      sourceEntityId: opportunity.id,
    });
    if (id) notifier.notifyCreated(id, { title: title.trim(), projectId: projectId || undefined, assigneeId });
    const validFeatures = opportunity.featureIds.filter((featureId) =>
      workspace.features.some((feature) => feature.id === featureId)
    );
    useProductWorkStore
      .getState()
      .setItemLinks(viewerId, [productKey], id, [productKey], validFeatures);
    const stagePatch =
      opportunity.stage !== 'Now'
        ? { stage: 'Now' as const, stageReason: 'New work created from feedback.' }
        : {};
    const error = useProductWorkStore.getState().editOpportunity(
      viewerId,
      productKey,
      opportunity.id,
      { itemIds: [...opportunity.itemIds, id], ...stagePatch },
      currentUser.id,
      clock
    );
    if (error) {
      onError(error);
      return;
    }
    onDone();
  };
  return (
    <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
      <h3 className="text-[13px] font-semibold text-foreground">New work for this opportunity</h3>
      <TextField label="Title" value={title} onChange={setTitle} />
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <SelectField
          label="Project"
          value={projectId}
          onChange={setProjectId}
          options={[
            { value: '', label: 'No project' },
            ...projects
              .filter((project) => project.status !== 'archived')
              .map((project) => ({ value: project.id, label: `${project.key} · ${project.name}` })),
          ]}
        />
        <SelectField
          label="Assignee"
          value={assigneeId}
          onChange={setAssigneeId}
          options={activeUsers.map((user) => ({ value: user.id, label: user.name }))}
        />
        <TextField label="Due date" type="date" value={dueDate} onChange={setDueDate} />
      </div>
      <TextField label="Context" value={notes} onChange={setNotes} textarea />
      <p className="text-[11px] text-muted-foreground">
        The new item gets a direct link to {productName} and the opportunity's feature context.
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="button" size="sm" onClick={save}>
          Create work
        </Button>
      </div>
    </div>
  );
};

export const PlanProjectForm: React.FC<{
  opportunity: Opportunity;
  visibleProjects: TabBase['projects'];
  linkedProjectIds: string[];
  onSave: (projectId: string, approve: boolean) => void;
}> = ({ opportunity, visibleProjects, linkedProjectIds, onSave }) => {
  const [projectId, setProjectId] = useState('');
  const [approve, setApprove] = useState(false);
  const selected = visibleProjects.find((project) => project.id === projectId);
  const linked = selected
    ? linkedProjectIds.some((id) => id === selected.id || id === `project:${selected.id}`)
    : false;
  return (
    <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
      <h3 className="text-[13px] font-semibold text-foreground">Plan a project</h3>
      <SelectField
        label="Visible project"
        value={projectId}
        onChange={setProjectId}
        options={[
          { value: '', label: 'Choose a project' },
          ...visibleProjects.map((project) => ({
            value: project.id,
            label: `${project.key} · ${project.name}`,
          })),
        ]}
      />
      {selected && !linked && (
        <CheckField
          label={`Approve linking ${selected.name} to this product`}
          checked={approve}
          onCheckedChange={setApprove}
          hint="Existing project links are not rewritten silently."
        />
      )}
      <p className="text-[11px] text-muted-foreground">
        Planning context links {opportunity.title} to the project. Existing direct and feature links remain unchanged.
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          size="sm"
          disabled={!projectId}
          onClick={() => onSave(projectId, approve)}
        >
          Add project context
        </Button>
      </div>
    </div>
  );
};

export const EvidenceForm: React.FC<{
  onSave: (input: { sourceKind: string; sourceId: string; quote: string; sender: string; recordedAt: string }) => void;
}> = ({ onSave }) => {
  const [sourceKind, setSourceKind] = useState('interview');
  const [sourceId, setSourceId] = useState('');
  const [quote, setQuote] = useState('');
  const [sender, setSender] = useState('');
  const [recordedAt, setRecordedAt] = useState(new Date().toISOString().slice(0, 10));
  return (
    <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
      <h3 className="text-[13px] font-semibold text-foreground">Add evidence</h3>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <SelectField
          label="Source kind"
          value={sourceKind}
          onChange={setSourceKind}
          options={[
            { value: 'interview', label: 'Interview' },
            { value: 'ticket', label: 'Support ticket' },
            { value: 'meeting', label: 'Meeting' },
            { value: 'base', label: 'Base record' },
            { value: 'manual', label: 'Manual note' },
          ]}
        />
        <TextField
          label="Source ID (optional)"
          value={sourceId}
          onChange={setSourceId}
          hint="The same source kind and ID is deduplicated."
        />
        <TextField label="Quote or summary" value={quote} onChange={setQuote} />
        <TextField label="Sender" value={sender} onChange={setSender} />
        <TextField label="Recorded date" type="date" value={recordedAt} onChange={setRecordedAt} />
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          size="sm"
          onClick={() => onSave({ sourceKind, sourceId, quote, sender, recordedAt: `${recordedAt}T12:00:00.000Z` })}
        >
          Save evidence
        </Button>
      </div>
    </div>
  );
};
