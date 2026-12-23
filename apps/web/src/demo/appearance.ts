import { type Appearance, isAppearanceColor, isEmoji, isIconName } from '../lib/appearance';
import { type FieldError, fieldError } from './http';

/** The body keys of an icon and colour, for the known-field sets of each endpoint. */
export const APPEARANCE_KEYS = ['icon', 'color'] as const;

/** What serde refuses before the handler runs: anything but a string or null. */
export function appearanceShapeErrors(obj: Record<string, unknown>): FieldError[] {
  return APPEARANCE_KEYS.filter((key) => key in obj && obj[key] !== null && typeof obj[key] !== 'string').map((key) =>
    fieldError(`/${key}`, 'invalid_type', `${key} must be a string.`)
  );
}

export function appearanceErrors(obj: Record<string, unknown>): FieldError[] {
  const { icon, color } = obj;
  const errors: FieldError[] = [];
  if (typeof icon === 'string' && !isIconName(icon) && !isEmoji(icon)) {
    errors.push(fieldError('/icon', 'invalid', 'Use an icon name or one emoji.'));
  }
  if (typeof color === 'string' && !isAppearanceColor(color)) {
    errors.push(fieldError('/color', 'invalid', 'Use one of the listed colors.'));
  }
  return errors;
}

/** The appearance after a request: an absent key keeps the stored value, null makes it automatic. */
export function patchedAppearance(obj: Record<string, unknown>, current: Appearance = {}): Required<Appearance> {
  const next = (key: keyof Appearance) => (key in obj ? ((obj[key] as string | null | undefined) ?? null) : (current[key] ?? null));
  return { icon: next('icon'), color: next('color') };
}

/** The API names of the fields that differ. */
export function changedAppearance(before: Appearance, after: Appearance): string[] {
  return APPEARANCE_KEYS.filter((key) => (before[key] ?? null) !== (after[key] ?? null));
}

/** Response fields: like the server, a field nobody picked is left out. */
export function appearanceFields({ icon, color }: Appearance): { icon?: string; color?: string } {
  return { ...(icon ? { icon } : {}), ...(color ? { color } : {}) };
}
