import { BriefcaseBusiness, CodeXml, Landmark, Layers, LifeBuoy, Megaphone, Palette, Settings2, Users } from 'lucide-react';
import { type EntityVisual, pickedVisual } from '../../../components/appearance/EntityIcon';
import type { Appearance } from '../../../lib/appearance';

export interface TeamVisual extends EntityVisual {
  /** One of the shared accent tones (`cal-tone-*`). */
  tone: string;
}

const KNOWN: readonly [RegExp, TeamVisual][] = [
  [/\b(product)\b/, { Icon: Layers, tone: 'cal-tone-blue' }],
  [/\b(engineering|platform|developers?|development|backend|frontend|mobile|qa|it)\b/, { Icon: CodeXml, tone: 'cal-tone-purple' }],
  [/\b(marketing|growth|brand|content|communications?)\b/, { Icon: Megaphone, tone: 'cal-tone-pink' }],
  [/\b(design|creative|ux)\b/, { Icon: Palette, tone: 'cal-tone-pink' }],
  [/\b(finance|accounting|legal|procurement)\b/, { Icon: Landmark, tone: 'cal-tone-green' }],
  [/\b(business|sales|partnerships?|commercial)\b/, { Icon: BriefcaseBusiness, tone: 'cal-tone-orange' }],
  [/\b(support|success|customers?)\b/, { Icon: LifeBuoy, tone: 'cal-tone-teal' }],
  [/\b(operations|ops|people|hr)\b/, { Icon: Settings2, tone: 'cal-tone-yellow' }],
];

const SPARE = ['cal-tone-blue', 'cal-tone-purple', 'cal-tone-teal', 'cal-tone-orange', 'cal-tone-pink', 'cal-tone-green'];

function automaticVisual(name: string): TeamVisual {
  const words = name.toLowerCase();
  const known = KNOWN.find(([pattern]) => pattern.test(words));
  if (known) return known[1];
  let sum = 0;
  for (const char of words) sum = (sum * 31 + char.charCodeAt(0)) % 9973;
  return { Icon: Users, tone: SPARE[sum % SPARE.length]! };
}

/**
 * A team keeps one icon and colour everywhere: what an owner or admin picked, else by what its name
 * says, else by the name itself.
 */
export function teamVisual(name: string, picked?: Appearance | null): TeamVisual {
  return pickedVisual(automaticVisual(name), picked);
}

/** The team whose picked icon a row shows. A name that two teams share finds neither, never the wrong one. */
export function findTeamLook(
  teams: readonly (Appearance & { id: string; name: string })[],
  name: string,
  id?: string | null
): Appearance | undefined {
  if (id) return teams.find((team) => team.id === id);
  const named = teams.filter((team) => team.name === name);
  return named.length === 1 ? named[0] : undefined;
}
