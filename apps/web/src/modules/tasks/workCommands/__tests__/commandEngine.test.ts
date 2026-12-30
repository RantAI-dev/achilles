import { afterEach, describe, expect, it } from 'bun:test';
import { INITIAL_TEAMS, SEED_PROJECTS, SEED_USERS } from '../../../../data/seedData';
import { WORKSPACE_TODAY_ISO } from '../../../../lib/taskDates';
import { resetAllStores } from '../../../../store/resetRegistry';
import type { TaskItem, TaskProject, UserProfile } from '../../../../types/achilles';
import { parseWorkCommand } from '../commandParser';
import {
  buildMovePreview,
  confirmWorkPreview,
  editPreviewDraft,
  previewForParsed,
  runImmediateCommand,
} from '../commandEngine';
import type { WorkCommandEnv } from '../types';

const ALEX = SEED_USERS[0] as UserProfile;
const JORDAN = SEED_USERS[1] as UserProfile;
const Q4L = SEED_PROJECTS.find((p) => p.key === 'Q4L') as TaskProject;
const WEB = SEED_PROJECTS.find((p) => p.key === 'WEB') as TaskProject;

function task(over: Partial<TaskItem> & { id: string; title: string }): TaskItem {
  return {
    key: over.id.toUpperCase(),
    completed: false,
    status: 'todo',
    dueDate: '2026-12-10',
    bucket: 'upcoming',
    priority: 'medium',
    sourceType: 'personal',
    sourceLabel: 'Personal',
    sourceModule: 'tasks',
    assigneeId: ALEX.id,
    reporterId: ALEX.id,
    projectId: Q4L.id,
    ...over,
  } as TaskItem;
}

function makeEnv(over: Partial<WorkCommandEnv> = {}): WorkCommandEnv {
  return {
    actor: ALEX,
    orgId: 'org-1',
    tasks: [
      task({ id: 't1', key: 'Q4L-1', title: 'Standalone launch task', projectId: Q4L.id }),
      task({ id: 't2', key: 'WEB-2', title: 'Second task', projectId: WEB.id }),
    ],
    projects: SEED_PROJECTS.map((project) => ({ ...project, memberIds: [...project.memberIds] })),
    teams: INITIAL_TEAMS.map((team) => ({ ...team, memberIds: [...team.memberIds] })),
    users: SEED_USERS.map((user) => ({ ...user })),
    activeProjectScope: null,
    tasksAccessible: true,
    localWorkAvailable: true,
    todayIso: WORKSPACE_TODAY_ISO,
    ...over,
  };
}

function makeHandlers(env: WorkCommandEnv) {
  const calls = { add: [] as Array<Record<string, unknown>>, update: [] as Array<[string, Record<string, unknown>]> };
  let failNextAdd = false;
  return {
    calls,
    setFailNextAdd(value: boolean) {
      failNextAdd = value;
    },
    handlers: {
      actor: env.actor,
      orgId: env.orgId,
      addTask(input: Record<string, unknown>) {
        calls.add.push(input);
        if (failNextAdd) {
          failNextAdd = false;
          return '';
        }
        const id = `created-${calls.add.length}`;
        env.tasks = [
          task({
            id,
            title: String(input.title),
            projectId: input.projectId as string | undefined,
            assigneeId: String(input.assigneeId),
            reporterId: String(input.reporterId),
            sourceLabel: String(input.sourceLabel ?? ''),
            sourceModule: (input.sourceModule as TaskItem['sourceModule']) ?? 'tasks',
            dueDate: String(input.dueDate ?? ''),
          }),
          ...env.tasks,
        ];
        return id;
      },
      updateTask(id: string, patch: Record<string, unknown>) {
        calls.update.push([id, patch]);
        env.tasks = env.tasks.map((row) =>
          row.id === id ? ({ ...row, ...patch } as TaskItem) : row
        );
        return true;
      },
    },
  };
}

afterEach(() => resetAllStores());

describe('Work command parser and previews', () => {
  it('parses a one-off create, previews it, writes once and returns the deep link', () => {
    const env = makeEnv();
    const parsed = parseWorkCommand('Buat task Cek harga', env);
    expect(parsed).toMatchObject({
      kind: 'write',
      actionId: 'work.createTask',
      draft: { title: 'Cek harga', projectId: null, assigneeId: ALEX.id, dueDate: null },
    });
    const preview = previewForParsed(env, parsed!).preview!;
    expect(preview.fields.find((field) => field.label === 'Project')?.value).toBe('No project');
    expect(preview.scopeNote).toContain('Personal work');
    expect(preview.destructive).toBe(false);
    const handlers = makeHandlers(env);
    const first = confirmWorkPreview(env, preview, handlers.handlers as never);
    expect(first.ok).toBe(true);
    expect(first.result?.href).toBe(`/tasks?item=${encodeURIComponent(first.result!.itemId!)}`);
    expect(handlers.calls.add).toHaveLength(1);
    const input = handlers.calls.add[0];
    expect(input.title).toBe('Cek harga');
    expect(Object.prototype.hasOwnProperty.call(input, 'projectId')).toBe(true);
    expect(input.projectId).toBeUndefined();
    expect(input.reporterId).toBe(ALEX.id);
    expect(input.assigneeId).toBe(ALEX.id);
    expect(input.sourceLabel).toBe('Copilot command');

    const second = confirmWorkPreview(env, preview, handlers.handlers as never);
    expect(second.ok).toBe(true);
    expect(second.result?.itemId).toBe(first.result?.itemId);
    expect(handlers.calls.add).toHaveLength(1);
  });

  it('keeps an explicit No project over the active project scope', () => {
    const env = makeEnv({ activeProjectScope: Q4L.id });
    const parsed = parseWorkCommand('Buat task Cek harga tanpa project', env);
    expect(parsed).toMatchObject({ kind: 'write', draft: { title: 'Cek harga', projectId: null } });
    const preview = previewForParsed(env, parsed!).preview!;
    expect(preview.fields.find((field) => field.label === 'Project')?.value).toBe('No project');
  });

  it('suggests the active project scope when no project is mentioned, and previews a project change', () => {
    const env = makeEnv({ activeProjectScope: Q4L.id });
    const parsed = parseWorkCommand('Buat task Cek harga', env);
    expect(parsed).toMatchObject({ kind: 'write', draft: { projectId: Q4L.id } });
    const preview = previewForParsed(env, parsed!).preview!;
    expect(preview.scopeChanging).toBe(true);
    expect(preview.scopeNote).toContain(Q4L.name);
  });

  it('turns "untuk Jumat" into a one-off Friday due date, not a scheduled job', () => {
    const env = makeEnv();
    const parsed = parseWorkCommand('Buat task Cek harga untuk Jumat', env);
    expect(parsed).toMatchObject({
      kind: 'write',
      draft: { title: 'Cek harga', dueDate: '2026-12-04' },
    });
  });

  it('still previews a due-only prompt as a new task now, never as a scheduled job', () => {
    const env = makeEnv();
    const parsed = parseWorkCommand('Buat task untuk Jumat', env);
    expect(parsed).toMatchObject({
      kind: 'write',
      draft: { title: 'New task', dueDate: '2026-12-04' },
    });
  });

  it('disambiguates duplicate project names and asks for a clarification without a preview', () => {
    const env = makeEnv();
    env.projects = [
      ...env.projects,
      { ...Q4L, id: 'q4l-copy', key: 'Q4B' },
    ];
    const parsed = parseWorkCommand('Buat task Cek harga di Q4 Launch', env);
    expect(parsed?.kind).toBe('clarify');
    expect((parsed as { message: string }).message).toContain('Q4L');
    expect((parsed as { message: string }).message).toContain('Q4B');
  });

  it('disambiguates duplicate assignee names', () => {
    const env = makeEnv();
    env.users = [
      ...env.users,
      { ...ALEX, id: 'alex-copy', email: 'alex.copy@rantai.test' },
    ];
    const parsed = parseWorkCommand('Buat task Cek harga assign Alex', env);
    expect(parsed?.kind).toBe('clarify');
    expect((parsed as { message: string }).message).toContain('Which assignee');
  });

  it('refuses recurring/scheduled, email, approval and delete commands without writing', () => {
    const env = makeEnv();
    for (const [prompt, reason] of [
      ['Setiap Jumat buat task laporan mingguan', 'scheduled'],
      ['Create a weekly task every Monday', 'scheduled'],
      ['Kirim email status ke tim', 'email'],
      ['Approve the pricing request', 'approval'],
      ['Hapus task Q4L-201', 'delete'],
    ]) {
      const parsed = parseWorkCommand(prompt, env);
      expect(parsed).toMatchObject({ kind: 'refused', reason });
      expect((parsed as { message: string }).message).toMatch(/nothing was|nothing changed/i);
    }
  });

  it('refuses writes on a server door when the capture APIs are missing', () => {
    const env = makeEnv({ localWorkAvailable: false });
    const parsed = parseWorkCommand('Buat task Cek harga', env);
    expect(parsed?.kind).toBe('write');
    const outcome = previewForParsed(env, parsed!);
    expect(outcome.preview).toBeUndefined();
    expect(outcome.error).toContain('server work-items API');
    const disabledEnv = makeEnv({ tasksAccessible: false });
    const disabled = previewForParsed(disabledEnv, parseWorkCommand('Buat task Cek harga', disabledEnv)!);
    expect(disabled.preview).toBeUndefined();
    expect(disabled.error).toContain('not available');
  });

  it('shows only visible blocked work and never leaks a hidden blocker title', () => {
    const member = SEED_USERS.find((u) => u.orgRole === 'member') ?? { ...ALEX, orgRole: 'member' as const };
    const env = makeEnv({
      actor: member,
      tasks: [
        task({ id: 'blocked', title: 'Visible blocked item', blockedByKey: 'SECRET-1', assigneeId: member.id, reporterId: member.id, projectId: undefined }),
        task({ id: 'secret', key: 'SECRET-1', title: 'Secret private blocker', assigneeId: 'other', reporterId: 'other', projectId: undefined, status: 'in_progress' }),
      ],
    });
    const outcome = runImmediateCommand(env, { kind: 'read', actionId: 'work.showBlockers' });
    expect(outcome.content).toContain('Visible blocked item');
    expect(outcome.content).not.toContain('Secret private blocker');
    expect(outcome.citations).toEqual([{ label: 'BLOCKED', module: 'tasks', entityId: 'blocked' }]);
  });

  it('edits a draft into a new preview and refuses the superseded command id', () => {
    const env = makeEnv();
    const parsed = parseWorkCommand('Buat task Cek harga', env);
    const original = previewForParsed(env, parsed!).preview!;
    const edited = editPreviewDraft(env, original, { title: 'Cek harga baru' }).preview!;
    expect(edited.commandId).not.toBe(original.commandId);
    expect(edited.draft?.title).toBe('Cek harga baru');
    const handlers = makeHandlers(env);
    // Simulate useWorkCommands marking the old command superseded through edit.
    const { supersedePreviewCommand } = require('../workCommandStore') as typeof import('../workCommandStore');
    supersedePreviewCommand(original.commandId);
    const stale = confirmWorkPreview(env, original, handlers.handlers as never);
    expect(stale).toMatchObject({ ok: false, stale: true });
    expect(handlers.calls.add).toHaveLength(0);
    const fresh = confirmWorkPreview(env, edited, handlers.handlers as never);
    expect(fresh.ok).toBe(true);
    expect(handlers.calls.add[0].title).toBe('Cek harga baru');
  });

  it('rechecks ACL at confirmation and cancels a stale preview without a write', () => {
    const env = makeEnv();
    const parsed = parseWorkCommand(`Buat task Cek harga di ${Q4L.name}`, env);
    const preview = previewForParsed(env, parsed!).preview!;
    // Project becomes private and excludes the actor after the preview.
    env.projects = env.projects.map((project) =>
      project.id === Q4L.id
        ? { ...project, visibility: 'private', memberIds: [], leadId: 'someone-else' }
        : project
    );
    const handlers = makeHandlers(env);
    const outcome = confirmWorkPreview(env, preview, handlers.handlers as never);
    expect(outcome).toMatchObject({ ok: false, stale: true });
    expect(outcome.error).toBeTruthy();
    expect(handlers.calls.add).toHaveLength(0);
  });

  it('keeps a failed write retryable and reports the canonical failure', () => {
    const env = makeEnv();
    const preview = previewForParsed(env, parseWorkCommand('Buat task Cek harga', env)!).preview!;
    const handlers = makeHandlers(env);
    handlers.setFailNextAdd(true);
    const failed = confirmWorkPreview(env, preview, handlers.handlers as never);
    expect(failed).toMatchObject({ ok: false, stale: false });
    expect(failed.error).toContain('Could not create');
    const retried = confirmWorkPreview(env, preview, handlers.handlers as never);
    expect(retried.ok).toBe(true);
    expect(handlers.calls.add).toHaveLength(2);
  });

  it('previews scope-changing move and assign writes, requires confirmation, and rejects stale snapshots', () => {
    const env = makeEnv();
    const move = previewForParsed(env, parseWorkCommand('Pindahkan Q4L-1 ke Website Redesign', env)!).preview!;
    expect(move).toBeDefined();
    expect(move.scopeChanging).toBe(true);
    expect(move.scopeNote).toContain('project scope');
    // The task changes after the preview: confirmation must refuse.
    env.tasks = env.tasks.map((row) =>
      row.id === 't1' ? { ...row, title: 'Changed meanwhile' } : row
    );
    const handlers = makeHandlers(env);
    const stale = confirmWorkPreview(env, move, handlers.handlers as never);
    expect(stale).toMatchObject({ ok: false, stale: true });
    expect(handlers.calls.update).toHaveLength(0);

    const env2 = makeEnv();
    const freshMove = previewForParsed(env2, parseWorkCommand('Move t1 to Website Redesign', env2)!).preview!;
    expect(freshMove).toBeDefined();
  });

  it('previews assignment and completion, and refuses move for guests', () => {
    const env = makeEnv();
    const assign = previewForParsed(env, parseWorkCommand('Assign t1 to Jordan Lee', env)!).preview!;
    expect(assign).toBeDefined();
    const assignee = env.users.find((u) => u.name === 'Jordan Lee');
    expect(assign.targetAssigneeId).toBe(assignee?.id);
    const handlers = makeHandlers(env);
    const assigned = confirmWorkPreview(env, assign, handlers.handlers as never);
    expect(assigned.ok).toBe(true);
    expect(handlers.calls.update[0][1]).toEqual({ assigneeId: assignee?.id });

    const complete = previewForParsed(env, parseWorkCommand('Complete t2', env)!).preview!;
    expect(complete).toBeDefined();
    const completed = confirmWorkPreview(env, complete, handlers.handlers as never);
    expect(completed.ok).toBe(true);
    expect(handlers.calls.update[1][1]).toEqual({ status: 'done' });

    const guest = { ...JORDAN, orgRole: 'guest' as const };
    const guestEnv = makeEnv({
      actor: guest,
      tasks: [task({ id: 'guest-task', key: 'WRK-9', title: 'Guest personal task', projectId: undefined, assigneeId: guest.id, reporterId: guest.id })],
    });
    const guestMove = buildMovePreview(guestEnv, 'guest-task', Q4L.id);
    expect(guestMove.preview).toBeUndefined();
    expect(guestMove.error).toContain('Guests cannot move');
  });

  it('offers a guest no project to create in and refuses one that is named', () => {
    const pilot = SEED_PROJECTS.find((project) => project.key === 'ENT')!;
    const guest = SEED_USERS.find((user) => user.orgRole === 'guest') as UserProfile;
    const env = makeEnv({ actor: guest, tasks: [] });
    expect(env.projects.find((project) => project.id === pilot.id)!.memberIds).toContain(guest.id);
    const parsed = parseWorkCommand('Buat task Cek harga', env)!;
    const preview = previewForParsed(env, parsed).preview!;
    expect(preview.draft?.projectId ?? null).toBeNull();
    const handlers = makeHandlers(env);
    expect(confirmWorkPreview(env, preview, handlers.handlers as never).ok).toBe(true);
    const inPilot = editPreviewDraft(env, preview, { projectId: pilot.id });
    expect(inPilot.preview).toBeUndefined();
    expect(inPilot.error).toContain('No project');
  });
});
