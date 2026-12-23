import { trimWhitespace } from '../../http';
import {
  type Res,
  type SchemaOf,
  invalidField,
  ok,
  validateText,
} from './common';

interface Preset {
  template: string;
  defaultView: string;
  defaultTypeId: string;
  stages: SchemaOf<'TeamStageLabels'>;
}

function preset(template: string): Preset {
  const stages = (todo: string, inProgress: string, inReview: string, done: string) => ({
    todo,
    inProgress,
    inReview,
    done,
  });
  switch (template) {
    case 'custom':
      return {
        template: 'Custom',
        defaultView: 'Board',
        defaultTypeId: 'task',
        stages: stages('To do', 'In progress', 'In review', 'Done'),
      };
    case 'engineering':
      return {
        template: 'Engineering',
        defaultView: 'Board',
        defaultTypeId: 'story',
        stages: stages('Backlog', 'Development', 'QA', 'Released'),
      };
    case 'marketing':
      return {
        template: 'Marketing',
        defaultView: 'Calendar',
        defaultTypeId: 'content',
        stages: stages('Draft', 'In review', 'Scheduled', 'Published'),
      };
    case 'business':
      return {
        template: 'Business',
        defaultView: 'List',
        defaultTypeId: 'proposal',
        stages: stages('Draft', 'Internal review', 'Sent', 'Accepted'),
      };
    case 'operations':
      return {
        template: 'Operations',
        defaultView: 'List',
        defaultTypeId: 'task',
        stages: stages('Received', 'In progress', 'Verification', 'Done'),
      };
    default:
      throw new Error('unreachable');
  }
}

export function defaultTeamSettings(teamId: string): SchemaOf<'TeamSettings'> {
  const value = preset('custom');
  return {
    teamId,
    template: value.template,
    defaultView: value.defaultView,
    defaultTypeId: value.defaultTypeId,
    stages: { ...value.stages },
    version: 1,
  };
}

export function cloneSettings(
  settings: SchemaOf<'TeamSettings'>
): SchemaOf<'TeamSettings'> {
  return { ...settings, stages: { ...settings.stages } };
}

export interface SettingsInput {
  template: string;
  defaultView: string;
  defaultTypeId?: string | null;
  stages?: SchemaOf<'TeamStageLabels'> | null;
}

export function validateSettingsInput(
  input: SettingsInput,
  prefix: string
): Res<{
  template: string;
  defaultView: string;
  defaultTypeId: string;
  stages: SchemaOf<'TeamStageLabels'>;
}> {
  const templateKey = trimWhitespace(input.template).toLowerCase();
  const value =
    templateKey === 'custom' ||
    templateKey === 'engineering' ||
    templateKey === 'marketing' ||
    templateKey === 'business' ||
    templateKey === 'operations'
      ? preset(templateKey)
      : null;
  if (!value) return invalidField(`${prefix}/template`);
  const viewKey = trimWhitespace(input.defaultView).toLowerCase();
  const view =
    viewKey === 'board'
      ? 'Board'
      : viewKey === 'list'
        ? 'List'
        : viewKey === 'calendar'
          ? 'Calendar'
          : viewKey === 'timeline'
            ? 'Timeline'
            : null;
  if (!view) return invalidField(`${prefix}/defaultView`);
  let defaultTypeId = value.defaultTypeId;
  if (input.defaultTypeId !== null && input.defaultTypeId !== undefined) {
    const parsed = validateText(
      input.defaultTypeId,
      60,
      `${prefix}/defaultTypeId`
    );
    if (!parsed.ok) return parsed;
    defaultTypeId = parsed.value;
  }
  let stages = { ...value.stages };
  if (input.stages !== null && input.stages !== undefined) {
    const raw = input.stages;
    const todo = validateText(raw.todo, 60, `${prefix}/stages/todo`);
    if (!todo.ok) return todo;
    const inProgress = validateText(
      raw.inProgress,
      60,
      `${prefix}/stages/inProgress`
    );
    if (!inProgress.ok) return inProgress;
    const inReview = validateText(
      raw.inReview,
      60,
      `${prefix}/stages/inReview`
    );
    if (!inReview.ok) return inReview;
    const done = validateText(raw.done, 60, `${prefix}/stages/done`);
    if (!done.ok) return done;
    stages = {
      todo: todo.value,
      inProgress: inProgress.value,
      inReview: inReview.value,
      done: done.value,
    };
  }
  return ok({
    template: value.template,
    defaultView: view,
    defaultTypeId,
    stages,
  });
}
