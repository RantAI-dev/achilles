import type { QueryClient } from '@tanstack/react-query';
import type { FeatureKey } from '../../../../api/access';
import type { ModuleId } from '../../../../types/achilles';
import type { ServerDestination } from '../contract';
import type { ContextKey } from '../../workTeams/contract';
import {
  ensureProducts,
  ensureProjects,
  ensureTeams,
  type CopilotClients,
} from './data';
import { explainBlockers } from './execute';
import { matchNamed, type ParsedCopilot } from './parse';
import type { CopilotEntry, CopilotRefs } from './types';

export interface ReadOutcome {
  content: string;
  tone?: CopilotEntry['tone'];
  navigate?: () => void;
  invalidate?: boolean;
}

export interface ReadsRuntime {
  nav: { open: (destination: ServerDestination) => void };
  app: { setActiveModule: (module: ModuleId) => void };
  access: { canAccess: (key: FeatureKey) => boolean };
  clients: CopilotClients;
  queryClient: QueryClient;
  scopeKey: string;
  scopeProjectId?: string;
  scopeProductId?: string;
  contextKey: ContextKey | null;
}

export async function executeReadCommand(
  command: Extract<ParsedCopilot, { kind: 'read' }>,
  readRefs: CopilotRefs,
  runtime: ReadsRuntime,
): Promise<ReadOutcome> {
  const {
    nav,
    app,
    access,
    clients,
    queryClient,
    scopeKey,
    scopeProjectId,
    scopeProductId,
    contextKey,
  } = runtime;
  if (command.actionId === 'work.openProject') {
    if (!command.query) return { content: 'Name the project you want to open.', tone: 'info' };
    const result = await ensureProjects(queryClient, clients, scopeKey);
    if (result.failed || !result.data) {
      return { content: "Couldn't load projects. Try again.", tone: 'error' };
    }
    const matched = matchNamed(result.data, command.query, (project) => ({
      name: project.name,
      key: project.key,
    }));
    if (matched.ambiguous.length > 1) {
      return {
        content: `Which project did you mean: ${matched.ambiguous
          .map((project) => `${project.name} (${project.key})`)
          .join(', ')}?`,
        tone: 'info',
      };
    }
    if (!matched.match) {
      return {
        content: `I couldn't find an accessible project matching “${command.query}”.`,
        tone: 'info',
      };
    }
    const project = matched.match;
    return {
      content: `Opening project ${project.name}.`,
      navigate: () => nav.open({ kind: 'project', id: project.id }),
    };
  }
  if (command.actionId === 'work.openProduct') {
    if (!command.query) return { content: 'Name the product you want to open.', tone: 'info' };
    const result = await ensureProducts(queryClient, clients, scopeKey);
    if (result.failed || !result.data) {
      return { content: "Couldn't load products. Try again.", tone: 'error' };
    }
    const matched = matchNamed(result.data, command.query, (product) => ({
      name: product.name,
    }));
    if (matched.ambiguous.length > 1) {
      return {
        content: `Which product did you mean: ${matched.ambiguous
          .map((product) => product.name)
          .join(', ')}?`,
        tone: 'info',
      };
    }
    if (!matched.match) {
      return {
        content: `I couldn't find an accessible product matching “${command.query}”.`,
        tone: 'info',
      };
    }
    const product = matched.match;
    return {
      content: `Opening product ${product.name}.`,
      navigate: () => nav.open({ kind: 'product', id: product.id }),
    };
  }
  if (command.actionId === 'work.openTeam') {
    if (!command.query) return { content: 'Name the team you want to open.', tone: 'info' };
    const result = await ensureTeams(queryClient, clients, scopeKey);
    if (result.failed || !result.data) {
      return { content: "Couldn't load teams. Try again.", tone: 'error' };
    }
    const matched = matchNamed(result.data, command.query, (team) => ({
      name: team.name,
      key: team.handle,
    }));
    if (matched.ambiguous.length > 1) {
      return {
        content: `Which team did you mean: ${matched.ambiguous
          .map((team) => team.name)
          .join(', ')}?`,
        tone: 'info',
      };
    }
    if (!matched.match) {
      return {
        content: `I couldn't find an accessible team matching “${command.query}”.`,
        tone: 'info',
      };
    }
    const team = matched.match;
    return {
      content: `Opening team ${team.name}.`,
      navigate: () => nav.open({ kind: 'team', id: team.id }),
    };
  }
  if (command.actionId === 'work.openTeams') {
    return {
      content: 'Opening teams.',
      navigate: () => nav.open({ kind: 'directory' }),
    };
  }
  if (command.actionId === 'work.openCalendar') {
    if (contextKey) {
      return {
        content: 'Opening the context calendar.',
        navigate: () => nav.open({ kind: 'calendar', context: contextKey }),
      };
    }
    if (!access.canAccess('calendar')) {
      return { content: "Calendar isn't available for your account.", tone: 'error' };
    }
    return {
      content: 'Opening Calendar.',
      navigate: () => app.setActiveModule('calendar'),
    };
  }
  if (command.actionId === 'work.openDashboard') {
    if (contextKey) {
      return {
        content: 'Opening the context dashboard.',
        navigate: () => nav.open({ kind: 'dashboard', context: contextKey }),
      };
    }
    if (!access.canAccess('workspace')) {
      return { content: "Dashboards aren't available for your account.", tone: 'error' };
    }
    return {
      content: 'Opening Workspace dashboards.',
      navigate: () => app.setActiveModule('workspace'),
    };
  }
  if (command.actionId === 'work.openRequests') {
    if (!access.canAccess('approvals')) {
      return { content: "Requests isn't available for your account.", tone: 'error' };
    }
    return {
      content: 'Opening Requests.',
      navigate: () => nav.open({ kind: 'requests' }),
    };
  }
  const projectLabel = scopeProjectId
    ? readRefs.projects.find((project) => project.id === scopeProjectId)?.name
    : undefined;
  const productLabel = scopeProductId
    ? readRefs.products.find((product) => product.id === scopeProductId)?.name
    : undefined;
  const result = await explainBlockers({
    items: clients.items,
    projectId: scopeProjectId,
    productId: scopeProductId,
    projectName: projectLabel,
    productName: productLabel,
    cachedItems: readRefs.items,
  });
  if (result.ok && result.text) return { content: result.text };
  return {
    content: result.error ?? "Couldn't load blocked work. Try again.",
    tone: 'error',
    invalidate: result.invalidate,
  };
}
