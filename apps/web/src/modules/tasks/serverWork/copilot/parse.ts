import type { TaskItem, TaskProject, TaskStatus, UserProfile } from '../../../../types/achilles';
import { parseWorkCommand } from '../../workCommands/commandParser';
import type { CreateTaskDraft, CopilotActor, CopilotReadActionId, CopilotRefs } from './types';

export interface ParseContext {
  refs: CopilotRefs;
  actor: CopilotActor;
  orgId: string;
  activeProjectId: string | null;
  todayIso: string;
}

export type ParsedCopilot =
  | { kind: 'refused'; actionId?: string; reason?: string; message: string }
  | { kind: 'clarify'; actionId?: string; message: string }
  | { kind: 'read'; actionId: CopilotReadActionId; query?: string }
  | { kind: 'write'; actionId: 'work.createTask'; draft: CreateTaskDraft }
  | { kind: 'write'; actionId: 'work.assignTask'; taskId: string; assigneeId: string }
  | { kind: 'write'; actionId: 'work.moveTask'; taskId: string; projectId: string | null }
  | { kind: 'write'; actionId: 'work.completeTask'; taskId: string }
  | null;

const TASK_STATUSES: readonly TaskStatus[] = [
  'triage',
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'declined',
];
const PRIORITIES = new Set(['urgent', 'high', 'medium', 'low']);
const ISSUE_TYPES = new Set(['epic', 'story', 'task', 'bug']);

function clean(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** Normalizes the few Indonesian/English variants the demo parser does not cover. */
export function normalizePrompt(raw: string): string {
  let text = clean(raw.replace(/^@copilot\s+/i, ''));
  text = text.replace(/\bbikin\b/gi, 'buat');
  text = text.replace(/\bwithout\s+(?:a\s+|any\s+)?(?:project|proyek)\b/gi, 'no project');
  text = text.replace(/^(pindahkan|move|transfer)\s+tugas\s+/i, '$1 ');
  text = text.replace(/^(assign|tugaskan|tetapkan|berikan)\s+tugas\s+/i, '$1 ');
  text = text.replace(/^(selesaikan|tandai|complete|finish|mark)\s+tugas\s+/i, '$1 ');
  text = text.replace(
    /^(mark|tandai)\s+(.+?)\s+(?:as|sebagai)\s+(done|complete|selesai)$/i,
    '$1 $2 $3',
  );
  const pic = /^(?:ubah|ganti)\s+(?:pic|assignee)\s+(?:task\s+|tugas\s+)?(.+?)\s+(?:ke|kepada|menjadi|jadi)\s+(.+)$/i.exec(
    text,
  );
  if (pic) text = `assign ${pic[1]} to ${pic[2]}`;
  return text;
}

function parserUser(actor: CopilotActor): UserProfile {
  return {
    id: actor.id,
    name: actor.name,
    initials: '?',
    role: '',
    orgRole: 'member',
    departmentId: '',
    departmentName: '',
    email: actor.email ?? '',
    timezone: '',
    workingHours: '',
    status: 'available',
    avatarColor: 'bg-muted',
  };
}

function parserActor(actor: CopilotActor): UserProfile {
  // The shared demo parser is only a syntax/title resolver here. All ACL, version and write
  // checks are done against the real server objects before preview and again before confirm, so
  // the parser adapter never needs to model server permissions.
  return { ...parserUser(actor), orgRole: 'owner' };
}

function toParseEnv(ctx: ParseContext) {
  const actor = parserActor(ctx.actor);
  const users = [parserUser(ctx.actor)];
  const seenUsers = new Set(users.map((user) => user.id));
  for (const entry of ctx.refs.directory) {
    if (seenUsers.has(entry.id)) continue;
    seenUsers.add(entry.id);
    users.push({
      id: entry.id,
      name: entry.displayName,
      initials: '?',
      role: entry.jobTitle || entry.role,
      orgRole: 'member',
      departmentId: entry.departmentId ?? '',
      departmentName: '',
      email: entry.email,
      timezone: entry.timeZone ?? '',
      workingHours: '',
      status: 'available',
      avatarColor: 'bg-muted',
    });
  }
  const projects: TaskProject[] = ctx.refs.projects.map((project) => ({
    id: project.id,
    key: project.key,
    name: project.name,
    color: project.color,
    description: project.description,
    leadId: project.leadId,
    memberIds: project.memberIds,
    ownerTeamId: project.ownerTeamId ?? undefined,
    visibility: 'company',
    status: project.state === 'archived' ? 'archived' : 'active',
  }));
  const tasks: TaskItem[] = ctx.refs.items.map((item) => ({
    id: item.id,
    key: item.key,
    title: item.title,
    projectId: item.projectId ?? undefined,
    assigneeId: item.assigneeId ?? '',
    reporterId: item.reporterId,
    status: TASK_STATUSES.includes(item.category as TaskStatus)
      ? (item.category as TaskStatus)
      : 'todo',
    completed: item.category === 'done' || item.category === 'declined',
    issueType: ISSUE_TYPES.has(item.typeKey)
      ? (item.typeKey as TaskItem['issueType'])
      : 'task',
    priority: PRIORITIES.has(item.priority)
      ? (item.priority as TaskItem['priority'])
      : 'medium',
    dueDate: item.dueOn ?? '',
    bucket: 'upcoming',
    sourceType: 'personal',
    sourceLabel: '',
    sourceModule: 'tasks',
  }));
  return {
    actor,
    orgId: ctx.orgId,
    tasks,
    projects,
    teams: [],
    users,
    activeProjectScope: ctx.activeProjectId,
    tasksAccessible: true,
    localWorkAvailable: true,
    todayIso: ctx.todayIso,
  };
}

function parseFallback(prompt: string): ParsedCopilot {
  const named = [
    [/^(?:buka|open|tampilkan|show)\s+(?:the\s+)?(?:project|proyek)\s+(.+)$/i, 'work.openProject'],
    [/^(?:buka|open|tampilkan|show)\s+(?:the\s+)?(?:product|produk)\s+(.+)$/i, 'work.openProduct'],
    [/^(?:buka|open|tampilkan|show)\s+(?:the\s+)?(?:team|tim)\s+(.+)$/i, 'work.openTeam'],
  ] as const;
  for (const [pattern, actionId] of named) {
    const match = pattern.exec(prompt);
    if (match) return { kind: 'read', actionId, query: clean(match[1] ?? '') };
  }
  if (/^(?:buka|open|tampilkan|show)\s+(?:the\s+)?(?:calendar|kalender)(?:\s+(?:saya|my|work|kerja))?\s*$/i.test(prompt)) {
    return { kind: 'read', actionId: 'work.openCalendar' };
  }
  if (/^(?:buka|open|tampilkan|show)\s+(?:the\s+)?(?:dashboard|dasbor)(?:\s+(?:saya|my|work|kerja))?\s*$/i.test(prompt)) {
    return { kind: 'read', actionId: 'work.openDashboard' };
  }
  if (/^(?:buka|open|tampilkan|show)\s+(?:the\s+)?(?:request\s*catalog|katalog\s+permintaan|requests?|permintaan)(?:\s+(?:saya|my|work|kerja))?\s*$/i.test(prompt)) {
    return { kind: 'read', actionId: 'work.openRequests' };
  }
  if (/^(?:buka|open|tampilkan|show)\s+(?:the\s+)?(?:teams?|tim)\s*$/i.test(prompt)) {
    return { kind: 'read', actionId: 'work.openTeams' };
  }
  if (
    /\b(blockers?|blocked|terhambat|penghambat)\b/i.test(prompt) &&
    /^(?:show|list|explain|summarize|ringkas|tampilkan|jelaskan|lihat|buka|open|what|why|apa|kenapa|mengapa)\b/i.test(
      prompt,
    )
  ) {
    return { kind: 'read', actionId: 'work.showBlockers' };
  }
  if (
    /^(?:approve|setujui|reject|tolak|decline|confirm\s+(?:the\s+)?release|konfirmasi\s+rilis)\b/i.test(
      prompt,
    )
  ) {
    return {
      kind: 'refused',
      reason: 'approval',
      message:
        "Copilot can't approve, reject or confirm requests or releases. Open the request to decide it yourself. Nothing was changed.",
    };
  }
  if (
    /^(?:delete|remove|archive|hapus|arsipkan)\b/i.test(prompt)
  ) {
    return {
      kind: 'refused',
      reason: 'delete',
      message:
        "Deleting or archiving work isn't available through Copilot. Open the item in Work. Nothing was changed.",
    };
  }
  if (
    /^(?:jalankan|run|kerjakan)\b/i.test(prompt) &&
    /\b(?:nanti|later|besok|jumat|senin|selasa|rabu|kamis|sabtu|minggu|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.test(
      prompt,
    )
  ) {
    return {
      kind: 'refused',
      reason: 'scheduled',
      message:
        "Recurring or scheduled instructions aren't supported yet. Nothing was created, scheduled, or sent.",
    };
  }
  if (/^(?:pindahkan|move|transfer)\b/i.test(prompt)) {
    return {
      kind: 'clarify',
      actionId: 'work.moveTask',
      message: 'Name a work item and destination project, for example: Move WRK-2 to Website.',
    };
  }
  if (/^(?:assign|tugaskan|tetapkan|berikan)\b/i.test(prompt)) {
    return {
      kind: 'clarify',
      actionId: 'work.assignTask',
      message: 'Name a work item and assignee, for example: Assign WRK-2 to Jordan Member.',
    };
  }
  if (/^(?:complete|finish|selesaikan|tandai|mark)\b/i.test(prompt)) {
    return {
      kind: 'clarify',
      actionId: 'work.completeTask',
      message: 'Name the work item to complete, for example: Complete WRK-2.',
    };
  }
  return null;
}

export function parseCopilotCommand(raw: string, ctx: ParseContext): ParsedCopilot {
  const prompt = normalizePrompt(raw);
  if (!prompt) return null;
  const parsed = parseWorkCommand(prompt, toParseEnv(ctx));
  if (parsed) {
    if (parsed.kind === 'refused') {
      return {
        kind: 'refused',
        reason: parsed.reason,
        message: parsed.message,
      };
    }
    if (parsed.kind === 'clarify') {
      return { kind: 'clarify', actionId: parsed.actionId, message: parsed.message };
    }
    if (parsed.kind === 'read') {
      if (parsed.actionId === 'work.showBlockers') {
        return { kind: 'read', actionId: 'work.showBlockers' };
      }
      if (parsed.actionId === 'work.openCalendar') {
        return { kind: 'read', actionId: 'work.openCalendar' };
      }
      if (parsed.actionId === 'work.openDashboard') {
        return { kind: 'read', actionId: 'work.openDashboard' };
      }
      if (parsed.actionId === 'work.openRequests') {
        return { kind: 'read', actionId: 'work.openRequests' };
      }
      if (parsed.actionId === 'work.openTeams') {
        return { kind: 'read', actionId: 'work.openTeams' };
      }
      return null;
    }
    if (parsed.actionId === 'work.createTask' && parsed.draft) {
      return {
        kind: 'write',
        actionId: 'work.createTask',
        draft: {
          title: parsed.draft.title,
          projectId: parsed.draft.projectId ?? null,
          assigneeId: parsed.draft.assigneeId ?? ctx.actor.id,
          dueOn: parsed.draft.dueDate ?? null,
          priority: parsed.draft.priority,
        },
      };
    }
    if (parsed.actionId === 'work.moveTask' && parsed.taskId) {
      return {
        kind: 'write',
        actionId: 'work.moveTask',
        taskId: parsed.taskId,
        projectId: parsed.projectId ?? null,
      };
    }
    if (parsed.actionId === 'work.assignTask' && parsed.taskId && parsed.assigneeId) {
      return {
        kind: 'write',
        actionId: 'work.assignTask',
        taskId: parsed.taskId,
        assigneeId: parsed.assigneeId,
      };
    }
    if (parsed.actionId === 'work.completeTask' && parsed.taskId) {
      return { kind: 'write', actionId: 'work.completeTask', taskId: parsed.taskId };
    }
    return { kind: 'clarify', actionId: parsed.actionId, message: 'Name a work item clearly.' };
  }
  return parseFallback(prompt);
}

export interface NamedMatch<T> {
  match: T | null;
  ambiguous: T[];
  none: boolean;
}

export function matchNamed<T>(
  rows: readonly T[],
  rawQuery: string,
  labels: (row: T) => { name: string; key?: string },
): NamedMatch<T> {
  const query = clean(rawQuery.toLowerCase()).replace(/^(?:the|project|proyek|product|produk|team|tim)\s+/i, '');
  if (!query) return { match: null, ambiguous: [], none: true };
  const scored = rows
    .map((row) => {
      const info = labels(row);
      const name = clean(info.name.toLowerCase());
      const key = clean((info.key ?? '').toLowerCase());
      let score = 0;
      if (name === query || (key && key === query)) score = 4;
      else if (name.startsWith(query) || query.startsWith(name) || (key && (key.startsWith(query) || query.startsWith(key)))) score = 3;
      else if (name.includes(query) || (key && key.includes(query))) score = 2;
      else if (query.includes(name)) score = 1;
      return { row, score };
    })
    .filter((entry) => entry.score > 0);
  if (scored.length === 0) return { match: null, ambiguous: [], none: true };
  const best = Math.max(...scored.map((entry) => entry.score));
  const top = scored.filter((entry) => entry.score === best).map((entry) => entry.row);
  if (top.length === 1) return { match: top[0]!, ambiguous: [], none: false };
  return { match: null, ambiguous: top, none: false };
}
