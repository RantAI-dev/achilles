import type { Case } from './types.ts';

/** Starting and stopping the containers, which every group pays once. */
const STACK_SECONDS = 40;
/** A run of a group takes at most ten minutes, also on a busy machine. */
export const LIMIT_SECONDS = 420;

/** Cases in their order, cut where the stack has to be another one and so that no group is planned longer than the limit. */
export function groupsOf(cases: readonly Case[], limit = LIMIT_SECONDS): Case[][] {
  const groups: Case[][] = [];
  let left = 0;
  for (const each of cases) {
    if (STACK_SECONDS + each.seconds > limit) throw new Error(`${each.name} alone is longer than a group may be`);
    if (each.seconds > left || each.setup !== groups.at(-1)?.[0]?.setup) {
      groups.push([]);
      left = limit - STACK_SECONDS;
    }
    groups.at(-1)!.push(each);
    left -= each.seconds;
  }
  return groups;
}

export function choose(cases: readonly Case[], given: { case?: string; group?: string }): Case[] {
  if (given.case !== undefined) {
    const names = given.case.split(',');
    const unknown = names.filter((name) => !cases.some((each) => each.name === name));
    if (unknown.length > 0) throw new Error(`no case "${unknown.join(', ')}", there are ${cases.map(({ name }) => name).join(', ')}`);
    return cases.filter(({ name }) => names.includes(name));
  }
  if (given.group === undefined) return [...cases];
  const groups = groupsOf(cases);
  const group = groups[Number(given.group) - 1];
  if (!group) throw new Error(`--group is 1 to ${groups.length}`);
  return group;
}
