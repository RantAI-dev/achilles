import { useMemo } from 'react';
import { canViewProject } from '../../../lib/permissions';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskProject, UserProfile } from '../../../types/achilles';
import type { WorkSurface } from '../workSurface';
import { addCalendarDays, minIso, todayOr } from './dates';
import { defaultDelivery } from './defaults';
import { computeProjectHealth, type HealthResult } from './health';
import { projectItems } from './items';
import { getProjectAccess, linkedProductKeys } from './permissions';
import { personaKeyFor, useDeliveryStore } from './store';
import { useDeliveryRunner } from './runner';
import type { ProjectDeliveryState } from './types';

/** One project as Portfolio shows it: health and progress, who leads it, and where it runs on the calendar. */
export interface PortfolioRow {
  project: TaskProject;
  delivery: ProjectDeliveryState;
  health: HealthResult;
  lead?: UserProfile;
  /** The lead first, then the other members the viewer can see. */
  members: UserProfile[];
  /** Names of the teams working on it: the owner team, then the linked ones. */
  teams: string[];
  /** Product keys (`product:…`) the project is linked to. */
  products: string[];
  /** The earliest start or due date of its work, so a roadmap bar has a left edge. */
  start: string;
  archived: boolean;
}

/** Every project the viewer may see, once each, with the delivery state this persona keeps. */
export function usePortfolioData(surface: WorkSurface) {
  const { currentUser, users, organization, teams: orgTeams } = useAchilles();
  const today = todayOr();
  const personaKey = personaKeyFor(organization.id, currentUser.id);
  useDeliveryRunner(personaKey);
  const personas = useDeliveryStore((state) => state.personas[personaKey]);

  const rows = useMemo<PortfolioRow[]>(() => {
    const userById = new Map(users.map((user) => [user.id, user]));
    const teamName = new Map(orgTeams.map((team) => [team.id, team.name]));
    const seen = new Set<string>();
    const out: PortfolioRow[] = [];
    for (const project of surface.projects) {
      if (seen.has(project.id)) continue;
      seen.add(project.id);
      if (!canViewProject(currentUser, project, orgTeams)) continue;
      const delivery = personas?.[project.id] ?? defaultDelivery(project, surface.items, today);
      const contextKey = `project:${project.id}`;
      const context = surface.teams.contexts.find((item) => item.key === contextKey);
      const access = getProjectAccess(currentUser, project, orgTeams, context);
      const products = linkedProductKeys(surface.teams, project.id);
      const health = computeProjectHealth(project, surface.items, delivery, {
        today,
        canReadBudget: access.canReadBudget,
        linkedProducts: products,
      });
      const teamIds = [
        ...(project.ownerTeamId ? [project.ownerTeamId] : []),
        ...surface.teams.links.filter((link) => link.context === contextKey).map((link) => link.teamId),
      ];
      const teams = [...new Set(teamIds)].map((id) => teamName.get(id)).filter((name): name is string => !!name);
      const memberIds = [...new Set([project.leadId, ...project.memberIds])];
      const members = memberIds.map((id) => userById.get(id)).filter((user): user is UserProfile => !!user);
      const work = projectItems(surface.items, project.id);
      const start =
        minIso(...work.map((item) => item.startDate ?? item.dueDate)) ?? addCalendarDays(delivery.targetDate, -28);
      out.push({
        project,
        delivery,
        health,
        lead: userById.get(project.leadId),
        members,
        teams,
        products,
        start: start > delivery.targetDate ? delivery.targetDate : start,
        archived: project.status === 'archived' || delivery.status === 'archived',
      });
    }
    return out;
  }, [surface.projects, surface.items, surface.teams, personas, currentUser, users, orgTeams, today]);

  return { rows, today };
}
