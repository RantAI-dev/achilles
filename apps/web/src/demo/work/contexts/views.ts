import type { CallerContext } from '../../handlers/auth';
import type { WorkState } from '../state';
import { isAdmin, isGuest } from './access';
import type { SchemaOf } from './common';

export type BudgetAccess = 'read' | 'manage' | null;

/** Matches the server's `BUDGET_ACCESS_EXPR` for the current actor, never a stored projection. */
export function budgetAccessFor(
  state: WorkState,
  caller: CallerContext,
  row: SchemaOf<'WorkProject'>
): BudgetAccess {
  if (isGuest(caller)) return null;
  if (row.leadId === caller.userId || isAdmin(caller)) return 'manage';
  return state.budgetGrants.get(row.id)?.get(caller.userId) ?? null;
}

export function projectView(
  state: WorkState,
  caller: CallerContext,
  row: SchemaOf<'WorkProject'>
): SchemaOf<'WorkProject'> {
  return {
    ...row,
    ownerTeamId: row.ownerTeamId ?? null,
    targetOn: row.targetOn ?? null,
    baselineTargetOn: row.baselineTargetOn ?? null,
    memberIds: [...row.memberIds].sort(),
    budgetAccess: budgetAccessFor(state, caller, row),
  };
}

export function productView(row: SchemaOf<'WorkProduct'>): SchemaOf<'WorkProduct'> {
  return { ...row, memberIds: [...row.memberIds].sort() };
}
