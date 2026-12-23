import { addDaysIso, parseTaskDate, WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import type { TaskItem, TaskProject, UserProfile } from '../../../types/achilles';
import { canChangeWorkItem, canViewWorkItem } from '../connectedWork/itemRules';
import type { WorkCommandActionId, WorkCommandDraft, WorkCommandEnv } from './types';
import { availableProjects, eligibleAssignees, TITLE_MAX } from './workRules';

export type ParsedWorkCommand =
  | { kind: 'refused'; reason: 'scheduled' | 'email' | 'approval' | 'delete'; message: string }
  | { kind: 'read'; actionId: WorkCommandActionId }
  | { kind: 'clarify'; message: string; actionId?: WorkCommandActionId }
  | {
      kind: 'write';
      actionId: 'work.createTask' | 'work.moveTask' | 'work.assignTask' | 'work.completeTask';
      draft?: WorkCommandDraft;
      taskId?: string;
      projectId?: string | null;
      assigneeId?: string;
    };

const WEEKDAYS: Record<string, number> = {
  sunday: 0, minggu: 0,
  monday: 1, senin: 1,
  tuesday: 2, selasa: 2,
  wednesday: 3, rabu: 3,
  thursday: 4, kamis: 4,
  friday: 5, jumat: 5, "jum'at": 5,
  saturday: 6, sabtu: 6,
};

const DATE_TOKEN =
  '(?:today|tomorrow|yesterday|hari\\s+ini|besok|lusa|sunday|monday|tuesday|wednesday|thursday|friday|saturday|sunday|minggu|senin|selasa|rabu|kamis|jumat|jum\'at|sabtu|\\d{4}-\\d{2}-\\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\s+\\d{1,2}(?:,?\\s*\\d{4})?)';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanSpace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function stripClause(text: string, index: number, length: number): string {
  return cleanSpace(`${text.slice(0, index)} ${text.slice(index + length)}`)
    .replace(/^[,;:\-–—\s]+|[,;:\-–—\s]+$/g, '')
    .replace(/\s+([,;])/g, '$1');
}

function parseDueToken(token: string, todayIso: string): string | null {
  const lower = cleanSpace(token.toLowerCase());
  if (!lower) return null;
  if (lower === 'besok') return addDaysIso(todayIso, 1);
  if (lower === 'lusa') return addDaysIso(todayIso, 2);
  if (lower === 'hari ini') return todayIso;
  const weekday = WEEKDAYS[lower];
  if (weekday !== undefined) {
    const today = parseTaskDate(todayIso) ?? parseTaskDate(WORKSPACE_TODAY_ISO)!;
    const todayWeekday = today.getUTCDay();
    const delta = (weekday - todayWeekday + 7) % 7;
    return addDaysIso(todayIso, delta);
  }
  const parsed = parseTaskDate(token);
  return parsed ? `${parsed.getUTCFullYear()}-${String(parsed.getUTCMonth() + 1).padStart(2, '0')}-${String(parsed.getUTCDate()).padStart(2, '0')}` : null;
}

function resolveProjectMention(
  env: WorkCommandEnv,
  phrase: string
): { project: TaskProject | null; ambiguous: TaskProject[]; none: boolean } {
  const text = cleanSpace(phrase).toLowerCase().replace(/^(?:the|project|proyek)\s+/i, '');
  if (!text) return { project: null, ambiguous: [], none: true };
  if (/^(?:no\s+project|tanpa\s+(?:project|proyek)|no\s+proyek)$/i.test(text)) {
    return { project: null, ambiguous: [], none: false };
  }
  const projects = availableProjects(env.actor, env.projects, env.teams);
  const scored = projects
    .map((project) => {
      const name = project.name.trim().toLowerCase();
      const key = project.key.trim().toLowerCase();
      let score = 0;
      if (name === text || key === text) score = 4;
      else if (name.startsWith(text) || text.startsWith(name) || key.startsWith(text)) score = 3;
      else if (name.includes(text)) score = 2;
      else if (text.includes(name)) score = 1;
      return { project, score };
    })
    .filter((entry) => entry.score > 0);
  const best = Math.max(0, ...scored.map((entry) => entry.score));
  const top = scored.filter((entry) => entry.score === best).map((entry) => entry.project);
  if (top.length === 1) return { project: top[0], ambiguous: [], none: false };
  if (top.length > 1) return { project: null, ambiguous: top, none: false };
  return { project: null, ambiguous: [], none: true };
}

function resolveUserMention(
  env: WorkCommandEnv,
  phrase: string,
  projectId: string | null
): { user: UserProfile | null; ambiguous: UserProfile[] } {
  const text = cleanSpace(phrase).toLowerCase();
  if (!text) return { user: null, ambiguous: [] };
  const candidates = eligibleAssignees(env, projectId);
  const exactFull = candidates.filter((user) => user.name.toLowerCase() === text);
  if (exactFull.length === 1) return { user: exactFull[0], ambiguous: [] };
  if (exactFull.length > 1) return { user: null, ambiguous: exactFull };
  const matches = candidates.filter((user) => {
    const lower = user.name.toLowerCase();
    return lower.split(/\s+/)[0] === text || lower.startsWith(`${text} `) || user.email.toLowerCase() === text;
  });
  if (matches.length === 1) return { user: matches[0], ambiguous: [] };
  return { user: null, ambiguous: matches };
}

function findProjectClause(
  env: WorkCommandEnv,
  text: string
): { rest: string; projectId: string | null; explicit: boolean; clarification?: string } {
  if (/\b(?:no\s+project|tanpa\s+(?:project|proyek)|no\s+proyek)\b/i.test(text)) {
    const match = /\b(?:no\s+project|tanpa\s+(?:project|proyek)|no\s+proyek)\b/i.exec(text)!;
    return {
      rest: stripClause(text, match.index, match[0].length),
      projectId: null,
      explicit: true,
    };
  }
  const clause =
    /\b(?:in|di|project|proyek|untuk|for|ke)\s+([^,;]+?)(?=\s+(?:assign(?:ed)?(?:\s+to)?|pic|penanggung\s+jawab|due|deadline|tenggat|jatuh\s+tempo|priority|prioritas)\b|[,;]|$)/i.exec(
      text
    );
  if (!clause) {
    return { rest: text, projectId: null, explicit: false };
  }
  const phrase = cleanSpace(clause[1]);
  // A date phrase ("untuk Jumat") or a user phrase is handled by date/assignee parsing.
  if (parseDueToken(phrase, env.todayIso)) {
    return { rest: text, projectId: null, explicit: false };
  }
  const lowerPhrase = phrase.toLowerCase();
  const matchesUser = env.users.some(
    (user) =>
      user.name.toLowerCase() === lowerPhrase ||
      user.name.toLowerCase().split(/\s+/)[0] === lowerPhrase ||
      user.email.toLowerCase() === lowerPhrase
  );
  if (matchesUser) return { rest: text, projectId: null, explicit: false };
  const resolved = resolveProjectMention(env, phrase);
  if (resolved.ambiguous.length > 1) {
    return {
      rest: text,
      projectId: null,
      explicit: true,
      clarification: `Which project did you mean: ${resolved.ambiguous
        .map((project) => `${project.name} (${project.key})`)
        .join(', ')}?`,
    };
  }
  if (!resolved.project) {
    return {
      rest: text,
      projectId: null,
      explicit: true,
      clarification: `I couldn't find an accessible project matching "${phrase}". Choose a project you can read or No project.`,
    };
  }
  return {
    rest: stripClause(text, clause.index, clause[0].length),
    projectId: resolved.project.id,
    explicit: true,
  };
}

function findAssigneeClause(
  env: WorkCommandEnv,
  text: string,
  projectId: string | null
): { rest: string; assigneeId: string | null; clarification?: string } {
  const clause =
    /\b(?:assign(?:ed)?(?:\s+to)?|tugaskan\s+ke|kepada|pic|penanggung\s+jawab|to|untuk)\s+([A-Z][\p{L}.'-]*(?:\s+[A-Z][\p{L}.'-]*)?)/u.exec(
      text
    );
  if (!clause) return { rest: text, assigneeId: null };
  const phrase = cleanSpace(clause[1]);
  const resolved = resolveUserMention(env, phrase, projectId);
  if (resolved.ambiguous.length > 1) {
    return {
      rest: text,
      assigneeId: null,
      clarification: `Which assignee did you mean: ${resolved.ambiguous
        .map((user) => user.name)
        .join(', ')}?`,
    };
  }
  if (!resolved.user) {
    // Only explicit assignment keywords make an unmatched name an error; "untuk" may be a project.
    if (/^(?:assign(?:ed)?|kepada|pic|penanggung|tugaskan)$/i.test(clause[0].trim().split(/\s+/)[0] ?? '')) {
      return {
        rest: text,
        assigneeId: null,
        clarification: `I couldn't find an active assignee named "${phrase}" who can access that destination.`,
      };
    }
    return { rest: text, assigneeId: null };
  }
  return {
    rest: stripClause(text, clause.index, clause[0].length),
    assigneeId: resolved.user.id,
  };
}

function findDueClause(
  env: WorkCommandEnv,
  text: string
): { rest: string; dueDate: string | null; clarification?: string } {
  const dueRegex = new RegExp(
    `\\b(?:due(?:\\s+on)?|deadline(?:\\s+on)?|tenggat(?:\\s+tempo)?|jatuh\\s+tempo|by)\\s*:?\\s*(${DATE_TOKEN})`,
    'i'
  );
  const dueMatch = dueRegex.exec(text);
  if (dueMatch) {
    const iso = parseDueToken(dueMatch[1], env.todayIso);
    if (!iso) return { rest: text, dueDate: null, clarification: 'Choose a valid due date.' };
    return {
      rest: stripClause(text, dueMatch.index, dueMatch[0].length),
      dueDate: iso,
    };
  }
  const forRegex = new RegExp(`\\b(?:untuk|for|pada)\\s+(${DATE_TOKEN})\\b`, 'i');
  const forMatch = forRegex.exec(text);
  if (forMatch) {
    const iso = parseDueToken(forMatch[1], env.todayIso);
    if (iso) {
      return {
        rest: stripClause(text, forMatch.index, forMatch[0].length),
        dueDate: iso,
      };
    }
  }
  return { rest: text, dueDate: null };
}

function resolveTaskMention(
  env: WorkCommandEnv,
  phrase: string
): { task: TaskItem | null; clarification?: string } {
  const query = cleanSpace(phrase).replace(/^["'“”]|["'“”]$/g, '');
  if (!query) return { task: null, clarification: 'Name a work item to change.' };
  const visible = env.tasks.filter((task) =>
    canViewWorkItem(env.actor, task, [...env.projects], [...env.teams])
  );
  const lower = query.toLowerCase();
  const byId = visible.filter((task) => task.id.toLowerCase() === lower);
  if (byId.length === 1) return { task: byId[0] };
  const byKey = visible.filter((task) => task.key?.toLowerCase() === lower);
  if (byKey.length === 1) return { task: byKey[0] };
  if (byKey.length > 1) {
    return {
      task: null,
      clarification: `Which work item did you mean: ${byKey.map((task) => `${task.key} ${task.title}`).join(', ')}?`,
    };
  }
  const exactTitle = visible.filter((task) => task.title.trim().toLowerCase() === lower);
  const matches =
    exactTitle.length > 0
      ? exactTitle
      : visible.filter((task) => task.title.toLowerCase().includes(lower));
  if (matches.length === 1) return { task: matches[0] };
  if (matches.length > 1) {
    return {
      task: null,
      clarification: `Which work item did you mean: ${matches
        .slice(0, 4)
        .map((task) => `${task.key ?? task.title} · ${task.title}`)
        .join(', ')}?`,
    };
  }
  return { task: null, clarification: 'I couldn\'t find a visible work item with that name.' };
}

function defaultProjectFromScope(env: WorkCommandEnv): string | null {
  if (!env.activeProjectScope) return null;
  const project = availableProjects(env.actor, env.projects, env.teams).find(
    (row) => row.id === env.activeProjectScope
  );
  return project ? project.id : null;
}

export function parseWorkCommand(rawPrompt: string, env: WorkCommandEnv): ParsedWorkCommand | null {
  const prompt = rawPrompt.trim().replace(/^@copilot\s+/i, '');
  if (!prompt) return null;
  const lower = prompt.toLowerCase();

  // Scheduling and recurring instructions are refused before anything else, including a title
  // that happens to contain a weekday. "Buat task untuk Jumat" is a one-off due date and allowed.
  if (
    /\b(setiap|tiap|mingguan|harian|bulanan|tahunan|rutin|berulang|recurring|every|daily|weekly|monthly|yearly|schedule|scheduled|jadwalkan|otomatis|automatically)\b/i.test(
      prompt
    ) ||
    (/\b(jalankan|run|kerjakan)\b/i.test(prompt) && /\b(nanti|later)\b/i.test(prompt)) ||
    /\b(ingatkan|remind(?:\s+me)?|pengingat|reminder)\b/i.test(prompt)
  ) {
    return {
      kind: 'refused',
      reason: 'scheduled',
      message:
        "Recurring or scheduled instructions aren't supported yet. Nothing was created, scheduled, or sent.",
    };
  }

  const createMatch =
    /^(?:buat(?:kan)?|create|add|tambah(?:kan)?)\s+(?:(?:a|an|sebuah)\s+)?(?:task|tugas|work(?:\s+item)?|pekerjaan)\b\s*(.*)$/i.exec(
      prompt
    );
  if (createMatch) {
    let rest = cleanSpace(createMatch[1] ?? '');
    if (!rest) {
      return {
        kind: 'clarify',
        actionId: 'work.createTask',
        message: 'Add a title for the task, for example: Create task Review launch copy.',
      };
    }
    const projectResult = findProjectClause(env, rest);
    if (projectResult.clarification) {
      return { kind: 'clarify', actionId: 'work.createTask', message: projectResult.clarification };
    }
    rest = projectResult.rest;
    const dueResult = findDueClause(env, rest);
    if (dueResult.clarification) {
      return { kind: 'clarify', actionId: 'work.createTask', message: dueResult.clarification };
    }
    rest = dueResult.rest;
    const assigneeResult = findAssigneeClause(env, rest, projectResult.projectId ?? defaultProjectFromScope(env));
    if (assigneeResult.clarification) {
      return { kind: 'clarify', actionId: 'work.createTask', message: assigneeResult.clarification };
    }
    rest = assigneeResult.rest;
    const parsedTitle = cleanSpace(rest)
      .replace(/^(?:for|untuk|titled|berjudul)\s+/i, '')
      .replace(/^[,;:\-–—\s]+|[,;:\-–—\s]+$/g, '');
    const title = parsedTitle || (dueResult.dueDate ? 'New task' : '');
    if (!title) {
      return {
        kind: 'clarify',
        actionId: 'work.createTask',
        message: 'Add a title for the task, for example: Create task Review launch copy.',
      };
    }
    if (title.length > TITLE_MAX) {
      return {
        kind: 'clarify',
        actionId: 'work.createTask',
        message: `Use a title of 1 to ${TITLE_MAX} characters.`,
      };
    }
    const projectId = projectResult.explicit
      ? projectResult.projectId
      : defaultProjectFromScope(env);
    const assigneeId = assigneeResult.assigneeId ?? env.actor.id;
    if (projectId && assigneeId !== env.actor.id) {
      const assignee = env.users.find((user) => user.id === assigneeId);
      const project = env.projects.find((row) => row.id === projectId);
      const canAssign = eligibleAssignees(env, projectId).some((user) => user.id === assigneeId);
      if (!assignee || !project || !canAssign) {
        return {
          kind: 'clarify',
          actionId: 'work.createTask',
          message: 'The assignee cannot access that project. Choose another assignee or No project.',
        };
      }
    }
    return {
      kind: 'write',
      actionId: 'work.createTask',
      draft: {
        title,
        issueType: 'task',
        projectId,
        assigneeId,
        dueDate: dueResult.dueDate,
        priority: 'medium',
      },
    };
  }

  if (/^\s*(?:kirim|send|email|mail|balas|reply)\b/i.test(prompt)) {
    return {
      kind: 'refused',
      reason: 'email',
      message:
        "Sending email or messages from Work commands isn't available yet. Nothing was sent or created.",
    };
  }
  if (/^\s*(?:approve|setujui|confirm\s+(?:the\s+)?release|konfirmasi\s+rilis)\b/i.test(prompt)) {
    return {
      kind: 'refused',
      reason: 'approval',
      message:
        "Copilot can't approve requests or confirm releases. Open the item to decide it yourself. Nothing was changed.",
    };
  }
  if (/^\s*(?:hapus|delete|remove|arsipkan|archive)\b/i.test(prompt)) {
    return {
      kind: 'refused',
      reason: 'delete',
      message:
        "Deleting or archiving work isn't available through Copilot. Open the item in Work. Nothing was changed.",
    };
  }

  if (/\b(blockers?|blocked)\b/i.test(lower) && /\b(show|list|tampilkan|ringkas|summarize|lihat|open|buka)\b/i.test(lower)) {
    return { kind: 'read', actionId: 'work.showBlockers' };
  }
  if (/^(?:buka|open)\s+(?:kalender|calendar)(?:\s+saya|\s+work)?\s*$/i.test(prompt)) {
    return { kind: 'read', actionId: 'work.openCalendar' };
  }
  if (/^(?:buka|open)\s+(?:dashboard|dasbor)\s*$/i.test(prompt)) {
    return { kind: 'read', actionId: 'work.openDashboard' };
  }
  if (/^(?:buka|open|tampilkan)\s+(?:katalog\s+permintaan|request\s+catalog|requests?|permintaan)\s*$/i.test(prompt)) {
    return { kind: 'read', actionId: 'work.openRequests' };
  }
  if (/^(?:buka|open)\s+(?:tim|teams?)\s*$/i.test(prompt)) {
    return { kind: 'read', actionId: 'work.openTeams' };
  }

  const moveMatch = /^(?:pindahkan|move|transfer)\s+(?:task\s+|work\s+|item\s+)?(.+?)\s+(?:ke|to|into)\s+(.+)$/i.exec(prompt);
  if (moveMatch) {
    const taskResult = resolveTaskMention(env, moveMatch[1]);
    if (!taskResult.task) {
      return { kind: 'clarify', actionId: 'work.moveTask', message: taskResult.clarification! };
    }
    if (!canChangeWorkItem(env.actor, taskResult.task, [...env.projects], [...env.teams])) {
      return { kind: 'clarify', actionId: 'work.moveTask', message: 'That work item is read-only.' };
    }
    const projectResult = resolveProjectMention(env, moveMatch[2]);
    if (projectResult.ambiguous.length > 1) {
      return {
        kind: 'clarify',
        actionId: 'work.moveTask',
        message: `Which project did you mean: ${projectResult.ambiguous
          .map((project) => `${project.name} (${project.key})`)
          .join(', ')}?`,
      };
    }
    if (projectResult.none) {
      return {
        kind: 'clarify',
        actionId: 'work.moveTask',
        message: 'I couldn\'t find an accessible destination project.',
      };
    }
    const projectId = projectResult.project?.id ?? null;
    if (projectId === (taskResult.task.projectId ?? null)) {
      return { kind: 'clarify', actionId: 'work.moveTask', message: 'That work item is already in that project.' };
    }
    return { kind: 'write', actionId: 'work.moveTask', taskId: taskResult.task.id, projectId };
  }

  const assignMatch = /^(?:assign|tugaskan|tetapkan|berikan)\s+(?:task\s+|work\s+|item\s+)?(.+?)\s+(?:to|ke|kepada|untuk)\s+(.+)$/i.exec(prompt);
  if (assignMatch) {
    const taskResult = resolveTaskMention(env, assignMatch[1]);
    if (!taskResult.task) {
      return { kind: 'clarify', actionId: 'work.assignTask', message: taskResult.clarification! };
    }
    if (!canChangeWorkItem(env.actor, taskResult.task, [...env.projects], [...env.teams])) {
      return { kind: 'clarify', actionId: 'work.assignTask', message: 'That work item is read-only.' };
    }
    const projectId = taskResult.task.projectId ?? null;
    const userResult = resolveUserMention(env, assignMatch[2], projectId);
    if (userResult.ambiguous.length > 1) {
      return {
        kind: 'clarify',
        actionId: 'work.assignTask',
        message: `Which assignee did you mean: ${userResult.ambiguous.map((user) => user.name).join(', ')}?`,
      };
    }
    if (!userResult.user) {
      return {
        kind: 'clarify',
        actionId: 'work.assignTask',
        message: 'I couldn\'t find an active assignee who can access that work item.',
      };
    }
    if (userResult.user.id === taskResult.task.assigneeId) {
      return { kind: 'clarify', actionId: 'work.assignTask', message: 'That work item is already assigned to them.' };
    }
    return { kind: 'write', actionId: 'work.assignTask', taskId: taskResult.task.id, assigneeId: userResult.user.id };
  }

  const markDone = /^(?:complete|finish|selesaikan|tandai\s+selesai|mark\s+(?:task\s+)?(?:as\s+)?done)\s+(.+)$/i.exec(prompt);
  const suffixDone = /^(?:tandai|mark)\s+(.+?)\s+(?:selesai|done|complete)$/i.exec(prompt);
  if (markDone || suffixDone) {
    const phrase = (markDone?.[1] ?? suffixDone?.[1] ?? '').replace(/^task\s+/i, '');
    const taskResult = resolveTaskMention(env, phrase);
    if (!taskResult.task) {
      return { kind: 'clarify', actionId: 'work.completeTask', message: taskResult.clarification! };
    }
    if (!canChangeWorkItem(env.actor, taskResult.task, [...env.projects], [...env.teams])) {
      return { kind: 'clarify', actionId: 'work.completeTask', message: 'That work item is read-only.' };
    }
    if (taskResult.task.completed || taskResult.task.status === 'done') {
      return { kind: 'clarify', actionId: 'work.completeTask', message: 'That work item is already done.' };
    }
    return { kind: 'write', actionId: 'work.completeTask', taskId: taskResult.task.id };
  }

  return null;
}

export function escapeRegExpForTest(value: string): string {
  return escapeRegex(value);
}
