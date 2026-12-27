import type { Access, FeatureRoute } from '../../api/access';
import type { ModuleId } from '../../types/achilles';

export interface ScopeTargetsInput {
  serverEnabled: boolean;
  access: Pick<Access, 'canAccess' | 'route'>;
  isGuest: boolean;
  hasProducts: boolean;
  focusKind: 'product' | 'project' | null;
  focusLabel: string;
}

function formatList(items: readonly string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  return `${items.slice(0, -1).join(', ')} & ${items[items.length - 1]}`;
}

function demoRequestsFiltered(approvalsRoute: FeatureRoute, canAccessApprovals: boolean, isGuest: boolean): boolean {
  return canAccessApprovals && approvalsRoute === 'demo' && !isGuest;
}

/** Screens actually filtered when a product focus is active. */
export function productFilterTargets(input: Pick<ScopeTargetsInput, 'serverEnabled' | 'access' | 'isGuest'>): string[] {
  const { serverEnabled, access, isGuest } = input;
  const targets: string[] = [];
  if (serverEnabled || access.canAccess('tasks')) targets.push('Work');
  if (access.canAccess('home')) targets.push('Home');
  if (!serverEnabled && demoRequestsFiltered(access.route('approvals'), access.canAccess('approvals'), isGuest)) {
    targets.push('Requests');
  }
  return targets;
}

/**
 * Screens actually filtered when a project focus is active.
 * In server mode, Workspace assets do not have server project links and CommandPalette / Copilot
 * read the local prototype directory, so only Work (and Home in hybrid) are claimed.
 */
export function projectFilterTargets(input: Pick<ScopeTargetsInput, 'serverEnabled' | 'access' | 'isGuest'>): string[] {
  const { serverEnabled, access, isGuest } = input;
  if (serverEnabled) {
    return productFilterTargets(input);
  }
  const targets: string[] = [];
  if (access.canAccess('tasks')) targets.push('Work');
  if (access.canAccess('home')) targets.push('Home');
  if (access.canAccess('workspace')) targets.push('Workspace');
  if (demoRequestsFiltered(access.route('approvals'), access.canAccess('approvals'), isGuest)) {
    targets.push('Requests');
  }
  if (access.canAccess('copilot')) targets.push('Copilot');
  if (access.canAccess('search')) targets.push('Search');
  return targets;
}

/** Whether the active top-level module is actually filtered by the current focus. */
export function isScopeAppliedToModule(
  activeModule: ModuleId,
  input: Pick<ScopeTargetsInput, 'serverEnabled' | 'access' | 'isGuest' | 'focusKind'>,
): boolean {
  const { serverEnabled, access, isGuest, focusKind } = input;
  if (!focusKind) return false;
  if (activeModule === 'tasks') return serverEnabled || access.canAccess('tasks');
  if (activeModule === 'home') return access.canAccess('home');
  if (serverEnabled) return false;
  if (activeModule === 'approvals') {
    return demoRequestsFiltered(access.route('approvals'), access.canAccess('approvals'), isGuest);
  }
  if (activeModule === 'workspace') {
    return focusKind === 'project' && access.canAccess('workspace');
  }
  return false;
}

/** Truthful tooltip/title text for the ProjectScopeMenu trigger. */
export function buildScopeTriggerTitle(input: ScopeTargetsInput): string {
  const { serverEnabled, hasProducts, focusKind, focusLabel } = input;
  const productTargets = productFilterTargets(input);
  const projectTargets = projectFilterTargets(input);

  if (focusKind === 'product') {
    const scopeText = formatList(productTargets);
    return scopeText
      ? `Focused on ${focusLabel} (filters ${scopeText}) — click to switch`
      : `Focused on ${focusLabel} — click to switch`;
  }

  if (focusKind === 'project') {
    const scopeText = formatList(projectTargets);
    return scopeText
      ? `Focused on ${focusLabel} (filters ${scopeText}) — click to switch`
      : `Focused on ${focusLabel} — click to switch`;
  }

  if (serverEnabled) {
    const scopeText = formatList(projectTargets);
    return scopeText ? `Filter ${scopeText} by product or project` : 'Choose a product or project';
  }

  if (!hasProducts) {
    const scopeText = formatList(projectTargets);
    return scopeText ? `Filter ${scopeText} by project` : 'Choose a project';
  }

  const productSet = new Set(productTargets);
  const projectOnlyTargets = projectTargets.filter((name) => !productSet.has(name));
  if (productTargets.length > 0 && projectOnlyTargets.length > 0) {
    return `Filter ${formatList(productTargets)} by product or project; ${formatList(projectOnlyTargets)} by project`;
  }
  const scopeText = formatList(projectTargets);
  return scopeText ? `Filter ${scopeText} by product or project` : 'Choose a product or project';
}
