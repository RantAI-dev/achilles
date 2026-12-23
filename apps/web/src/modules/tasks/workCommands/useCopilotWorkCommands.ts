import { useAccess } from '../../../api/AccessProvider';
import { useAchilles } from '../../../store/AchillesContext';
import { useServerWorkCommands, type ServerWorkCommandsController } from '../serverWork/copilot/useServerWorkCommands';
import { useWorkCommands, type WorkCommandSurface } from './useWorkCommands';
import type { WorkCommandEntry } from './types';

interface DemoWorkCommands {
  kind: 'demo';
  entries: readonly WorkCommandEntry[];
  submit: (rawPrompt: string) => boolean;
  clear: () => void;
}

export type CopilotWorkCommands = DemoWorkCommands | ServerWorkCommandsController;

/**
 * Picks the command controller for the active transport door. Demo uses the browser-local command
 * engine; an API Work door uses the shared serverWork/copilot engine, and unknown prompts return
 * false so the caller can send them as normal Copilot prompts.
 */
export function useCopilotWorkCommands(surface: WorkCommandSurface): CopilotWorkCommands {
  const access = useAccess();
  const app = useAchilles();
  const tasksRoute = access.route('tasks');
  const api = tasksRoute === 'api' || !app.isDemoMode;
  const demo = useWorkCommands(surface);
  const remote = useServerWorkCommands(api);
  if (api) return remote;
  return {
    kind: 'demo',
    entries: demo.entries,
    submit: demo.submit,
    clear: demo.clear,
  };
}
