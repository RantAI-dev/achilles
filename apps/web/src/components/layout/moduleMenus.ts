import { useAccess } from '../../api/AccessProvider';
import type { ModuleId } from '../../types/achilles';

/**
 * Whether a module has a menu beside its page. Home never has one. Server Requests keeps its queues
 * in tabs on the page, and the menu only knows the demo's approvals, so it would show their counts.
 */
export function useHasModuleMenu(): (module: ModuleId) => boolean {
  const { route } = useAccess();
  return (module) => module !== 'home' && !(module === 'approvals' && route('approvals') === 'api');
}
