export { useWorkCommands, type WorkCommandController, type WorkCommandSurface } from './useWorkCommands';
export { useCopilotWorkCommands, type CopilotWorkCommands } from './useCopilotWorkCommands';
export { resolveSourceOpenTarget, sourceModuleAccessible, type SourceOpenTarget } from './sourceNavigation';
export { WorkCommandList } from './WorkCommandList';
export { WorkCreateDialog } from './WorkCreateDialog';
export { WorkLinkDialog } from './WorkLinkDialog';
export { WorkBacklinks } from './WorkBacklinks';
export { useSourceWorkController, useSourceBacklinks } from './useSourceWork';
export {
  chatMessageRef,
  meetingActionRef,
  meetingRef,
  makeChatSource,
  makeMeetingActionSource,
  workItemPath,
  openWorkItem,
} from './sourceRefs';
export {
  collectSourceBacklinks,
  createWorkFromSource,
  linkWorkToSource,
  workLocalAvailable,
} from './sourceOperations';
export {
  backlinkQueryForSource,
  backlinkRowsFromApi,
  captureInputForSource,
  normalizeResourceRef,
} from './sourceApi';
export { parseWorkCommand } from './commandParser';
export {
  buildCreatePreview,
  buildMovePreview,
  buildAssignPreview,
  buildCompletePreview,
  previewForParsed,
  editPreviewDraft,
  confirmWorkPreview,
  runImmediateCommand,
} from './commandEngine';
export {
  clearWorkCommandSurface,
  getOriginSourceKey,
  getSourceOriginItem,
  recordSourceOrigin,
} from './workCommandStore';
export { availableProjects, eligibleAssignees, validateTaskDraft, audienceNote } from './workRules';
export type {
  WorkSource,
  WorkBacklinkRow,
  WorkTaskDraft,
  WorkCommandDraft,
  WorkCommandPreview,
  WorkCommandEntry,
  WorkCommandEnv,
  WorkCommandActionId,
  SourceCreateResult,
} from './types';
