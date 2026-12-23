import { useAccess } from '../../api/AccessProvider';
import { useAchilles } from '../../store/AchillesContext';
import { useHasModuleMenu } from './moduleMenus';
import { useShellModules } from './useShellModules';

/** Whether the open page has a module menu (see moduleMenus), and its open state and label. */
export function useModuleMenu() {
  const { appMode, activeModule, sidebarOpen, setSidebarOpen } = useAchilles();
  const { canAccess } = useAccess();
  const shellModules = useShellModules();
  const hasModuleMenu = useHasModuleMenu();
  const effectiveAppMode = appMode === 'docs' && canAccess('docs') ? 'docs' : 'prototype';
  const hasMenu = effectiveAppMode === 'prototype' && shellModules.includes(activeModule) && hasModuleMenu(activeModule);
  return {
    hasMenu,
    open: sidebarOpen,
    toggle: () => setSidebarOpen(!sidebarOpen),
    label: sidebarOpen ? 'Hide module menu' : 'Show module menu',
  };
}
