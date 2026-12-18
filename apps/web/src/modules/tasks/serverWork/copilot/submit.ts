import type { CopilotClients } from './data';
import { classifyWorkError } from './execute';
import type { ParsedCopilot } from './parse';
import {
  assignPermissionError,
  buildAssignPreview,
  buildCompletePreview,
  buildCreatePreview,
  buildMovePreview,
  completePermissionError,
  movePermissionError,
  type PreviewContext,
} from './preview';
import type { CopilotActor, CopilotEntry, CopilotPreview } from './types';

export interface WriteCommandOutcome {
  content: string;
  tone?: CopilotEntry['tone'];
  preview?: CopilotPreview;
  invalidate?: boolean;
}

export async function resolveWriteCommand(input: {
  parsed: Extract<ParsedCopilot, { kind: 'write' }>;
  actor: CopilotActor;
  clients: CopilotClients;
  ctx: PreviewContext;
}): Promise<WriteCommandOutcome> {
  const { parsed, actor, clients, ctx } = input;
  if (parsed.actionId === 'work.createTask') {
    if (actor.orgRole === 'guest') {
      return { content: 'Guests cannot create work. Nothing was written.', tone: 'error' };
    }
    const preview = buildCreatePreview(ctx, parsed.draft);
    if (preview.validationError) return { content: preview.validationError, tone: 'info' };
    return {
      content: 'Review the task draft, then confirm to create it.',
      preview,
    };
  }

  let detail;
  try {
    detail = await clients.items.getWorkItem(parsed.taskId);
  } catch (caught) {
    const kind = classifyWorkError(caught);
    if (kind === 'denied') {
      return {
        content: 'That work item is unavailable. Nothing was written.',
        tone: 'error',
        invalidate: true,
      };
    }
    if (kind === 'session') {
      return {
        content: 'Your session ended. Sign in again.',
        tone: 'error',
        invalidate: true,
      };
    }
    return { content: "Couldn't load that work item. Try again.", tone: 'error' };
  }

  if (parsed.actionId === 'work.assignTask') {
    const denied = assignPermissionError(detail, actor);
    if (denied) return { content: `${denied} Nothing was written.`, tone: 'error' };
    const preview = buildAssignPreview(ctx, detail, parsed.assigneeId);
    if (preview.validationError) return { content: preview.validationError, tone: 'info' };
    return { content: 'Review the assignment, then confirm.', preview };
  }
  if (parsed.actionId === 'work.moveTask') {
    const denied = movePermissionError(detail, actor);
    if (denied) return { content: `${denied} Nothing was written.`, tone: 'error' };
    const preview = buildMovePreview(ctx, detail, parsed.projectId);
    if (preview.validationError) return { content: preview.validationError, tone: 'info' };
    return { content: 'Review the destination project, then confirm.', preview };
  }
  const denied = completePermissionError(detail);
  if (denied) return { content: `${denied} Nothing was written.`, tone: 'error' };
  return {
    content: 'Review the completion, then confirm.',
    preview: buildCompletePreview(ctx, detail),
  };
}
