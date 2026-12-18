import React, { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { useOrgCalendarSettings } from '../../../api/queries/useCalendar';
import { Button } from '../../../components/ui/button';
import type { SelectOption } from '../../../components/ui/select';
import { useAchilles } from '../../../store/AchillesContext';
import type { WorkSurface } from '../workSurface';
import { TriageEmpty, TriageIdle, TriageQueue, TriageReview } from '../TaskTriage';
import { canTriageProject } from '../../../lib/permissions';
import { LegacyReportIssueDialog } from './LegacyReportIssueDialog';

/** Old Triage deep links stay alive in Work without crowding its sidebar. */
export const LegacyTriage: React.FC<WorkSurface> = (surface) => {
  const {
    currentUser,
    users,
    teams,
    sprints,
    selectedTaskId,
    setSelectedTaskId,
    acceptTriageIssue,
    declineTriageIssue,
    navigateToEntity,
    getUserById,
  } = useAchilles();
  const calSettings = useOrgCalendarSettings();
  const holidayByDate = useMemo(
    () => new Map(calSettings.holidays.map((h) => [h.date, h] as const)),
    [calSettings.holidays],
  );
  const [reportOpen, setReportOpen] = useState(false);
  const focus = surface.teams.focus;
  const scopedProjectId = surface.projects.find((project) => `project:${project.id}` === focus)?.id;

  const issues = useMemo(() => {
    const focused = focus ? surface.items.filter((task) => surface.inContext(task, focus)) : surface.items;
    return focused.filter((task) => task.status === 'triage');
  }, [surface.items, surface.inContext, focus]);

  const selected = issues.find((issue) => issue.id === selectedTaskId) ?? issues[0] ?? null;
  const activeProjects = surface.projects.filter((project) => project.status !== 'archived');
  const projectOptions: SelectOption[] = activeProjects.map((project) => ({
    value: project.id,
    label: `${project.key} · ${project.name}`,
  }));
  const assigneeOptions: SelectOption[] = users.map((user) => ({ value: user.id, label: user.name }));

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-3 md:px-6">
        <span className="grid h-9 w-9 place-items-center rounded-lg bg-muted text-fg-2" aria-hidden="true">
          <Plus className="h-4 w-4 rotate-45" />
        </span>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-lg font-semibold tracking-[-0.01em] text-foreground">Triage</h1>
          <p className="text-xs text-fg-3">Incoming work waiting for a decision.</p>
        </div>
        <Button type="button" size="sm" onClick={() => setReportOpen(true)} className="h-8 max-md:h-11">
          <Plus className="h-4 w-4" />
          Report issue
        </Button>
      </header>
      <div className="flex min-h-0 flex-1 overflow-hidden max-md:flex-col">
        <TriageQueue
          issues={issues}
          projects={surface.projects}
          getUser={getUserById}
          fallbackReporterId={currentUser.id}
          selectedId={selected?.id ?? null}
          onSelect={setSelectedTaskId}
          empty={
            <TriageEmpty
              projectName={scopedProjectId ? surface.projects.find((project) => project.id === scopedProjectId)?.name : undefined}
              onShowAll={() => surface.teams.setFocus(null)}
              onReport={() => setReportOpen(true)}
            />
          }
        />
        <div className="min-w-0 flex-1 overflow-y-auto">
          {selected ? (
            (() => {
              const project = selected.projectId ? surface.projects.find((p) => p.id === selected.projectId) : undefined;
              return (
                <TriageReview
                  key={selected.id}
                  issue={selected}
                  project={project}
                  lead={project ? getUserById(project.leadId) : undefined}
                  reporter={getUserById(selected.reporterId ?? currentUser.id)}
                  canTriage={canTriageProject(currentUser, project, teams)}
                  projects={activeProjects}
                  projectOptions={projectOptions}
                  assigneeOptions={assigneeOptions}
                  sprints={sprints}
                  defaultProjectId={activeProjects[0]?.id ?? '__none__'}
                  fallbackAssigneeId={currentUser.id}
                  getUser={getUserById}
                  onOpenSource={() => navigateToEntity(selected.sourceModule, selected.sourceEntityId)}
                  onAccept={(destination, draft) => acceptTriageIssue(selected.id, { destination, ...draft })}
                  onDecline={(decision, note) => declineTriageIssue(selected.id, decision, note)}
                  weekStartsOn={calSettings.weekStartsOn}
                  workingDays={calSettings.workingDays}
                  holidayByDate={holidayByDate}
                />
              );
            })()
          ) : (
            <TriageIdle />
          )}
        </div>
      </div>
      <LegacyReportIssueDialog open={reportOpen} onOpenChange={setReportOpen} />
    </div>
  );
};
