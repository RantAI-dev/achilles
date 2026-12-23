import type { TaskItem, TaskProject, Team, UserProfile } from '../../../../types/achilles';
import { defaultDelivery } from '../defaults';
import type { ProjectDeliveryState, WorkItem } from '../types';

export function makeUser(overrides: Partial<UserProfile> & { id: string }): UserProfile {
  return {
    name: overrides.id,
    initials: overrides.id.slice(0, 2).toUpperCase(),
    role: 'Member',
    orgRole: 'member',
    departmentId: 'd1',
    departmentName: 'Product',
    email: `${overrides.id}@example.test`,
    timezone: 'UTC',
    workingHours: '09:00–17:00',
    status: 'available',
    avatarColor: '#4C8DFF',
    ...overrides,
  };
}

export function makeTeam(overrides: Partial<Team> & { id: string }): Team {
  return {
    name: overrides.id,
    handle: overrides.id.toLowerCase(),
    description: '',
    leadId: 'u1',
    memberIds: ['u1'],
    ...overrides,
  };
}

export function makeProject(overrides: Partial<TaskProject> = {}): TaskProject {
  return {
    id: 'p1',
    key: 'PRJ',
    name: 'Project',
    color: '#4C8DFF',
    description: 'Project brief',
    leadId: 'lead',
    memberIds: ['lead', 'member'],
    visibility: 'company',
    status: 'active',
    ...overrides,
  };
}

export function makeItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'i1',
    key: 'PRJ-1',
    issueType: 'task',
    title: 'Task',
    completed: false,
    status: 'todo',
    dueDate: '2026-12-10',
    startDate: '2026-12-01',
    bucket: 'upcoming',
    priority: 'medium',
    sourceType: 'personal',
    sourceLabel: '',
    sourceModule: 'tasks',
    assigneeId: 'member',
    projectId: 'p1',
    ...overrides,
  } as WorkItem;
}

export function makeDelivery(
  overrides: Partial<ProjectDeliveryState> = {},
  project: TaskProject = makeProject()
): ProjectDeliveryState {
  const base = defaultDelivery(project, [], '2026-12-10');
  return {
    ...base,
    targetDate: '2026-12-15',
    originalTargetDate: '2026-12-15',
    ...overrides,
  };
}

export function asTaskItem(item: WorkItem): TaskItem {
  return item;
}
