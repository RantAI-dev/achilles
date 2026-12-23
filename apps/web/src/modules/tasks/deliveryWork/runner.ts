import { useEffect, useRef } from 'react';
import { useAchilles } from '../../../store/AchillesContext';
import type { Team } from '../../../types/achilles';
import { todayOr } from './dates';
import { useDeliveryStore } from './store';
import type { ItemMeta, TemplateTaskSpec } from './types';

function matchTeam(teamSpec: string | undefined, teams: Team[]): Team | undefined {
  if (!teamSpec) return undefined;
  const needle = teamSpec.trim().toLowerCase();
  return teams.find((team) => {
    const name = team.name.toLowerCase();
    const handle = team.handle.toLowerCase();
    return name === needle || handle === needle || name.includes(needle) || handle.includes(needle);
  });
}

/**
 * Creates template work rows one per committed render so addTask sees the task it just added and
 * generates a distinct public key for every row. Also applies queued project metadata updates.
 */
export function useDeliveryRunner(personaKey: string): void {
  const { addTask, updateProject, projects, teams, currentUser } = useAchilles();
  const pendingTemplates = useDeliveryStore((state) => state.pendingTemplates[personaKey]);
  const pendingUpdates = useDeliveryStore((state) => state.pendingUpdates[personaKey]);
  const recordTemplateTask = useDeliveryStore((state) => state.recordTemplateTask);
  const removeProjectUpdate = useDeliveryStore((state) => state.removeProjectUpdate);
  const busy = useRef(false);

  useEffect(() => {
    if (busy.current) return;
    const update = (pendingUpdates ?? []).find((candidate) =>
      projects.some((project) => project.id === candidate.projectId)
    );
    if (update) {
      busy.current = true;
      updateProject(update.projectId, update.patch);
      removeProjectUpdate(personaKey, update.id);
      busy.current = false;
      return;
    }

    const pendingList = Object.values(pendingTemplates ?? {});
    const pending = pendingList.find((candidate) =>
      projects.some((project) => project.id === candidate.projectId)
    );
    if (!pending) return;
    const spec: TemplateTaskSpec | undefined = pending.plan.specs.find(
      (candidate) => !pending.createdIds[candidate.specId]
    );
    if (!spec) return;
    const parentTaskId = spec.parentSpecId ? pending.createdIds[spec.parentSpecId] : undefined;
    if (spec.parentSpecId && !parentTaskId) return;

    busy.current = true;
    try {
      const project = projects.find((candidate) => candidate.id === spec.projectId);
      const team = matchTeam(spec.teamSpec, teams);
      const baseDate = todayOr();
      const taskId = addTask({
        title: spec.title,
        issueType: spec.issueType ?? 'task',
        dueDate: spec.dueDate ?? baseDate,
        startDate: spec.startDate ?? spec.dueDate ?? baseDate,
        priority: spec.priority ?? 'medium',
        status: spec.status ?? 'todo',
        labels: spec.labels,
        epicId: parentTaskId,
        projectId: spec.projectId,
        assigneeId: spec.assigneeId ?? currentUser.id,
        reporterId: currentUser.id,
        sourceType: 'personal',
        sourceLabel: project ? `${project.name} template` : 'Project template',
        sourceModule: 'tasks',
      });
      const meta: ItemMeta = {
        teamId: team?.id,
        teamLabel: spec.teamSpec,
        publishDate: spec.publishDate,
        role: spec.role ?? 'task',
      };
      recordTemplateTask(personaKey, spec.projectId, spec, taskId, meta);
    } finally {
      busy.current = false;
    }
  }, [
    personaKey,
    pendingTemplates,
    pendingUpdates,
    projects,
    teams,
    addTask,
    updateProject,
    recordTemplateTask,
    removeProjectUpdate,
    currentUser.id,
  ]);
}
