/** Sheet names: why the model refuses one, and names for new sheets and copies. */
import { validName } from '../model/actions/sheets';
import { MAX_SHEET_NAME_UTF16 } from '../model/limits';

export function nameProblem(name: string): string | null {
  if (validName(name)) return null;
  if (name === '') return 'Enter a name';
  if (name.length > MAX_SHEET_NAME_UTF16) return `Use ${MAX_SHEET_NAME_UTF16} characters or fewer`;
  if (name.startsWith("'") || name.endsWith("'")) return 'A name cannot start or end with an apostrophe';
  return 'A name cannot contain [ ] : * ? / \\ ` or line breaks';
}

const taken = (names: readonly string[], name: string) => names.some((held) => held.toLowerCase() === name.toLowerCase());

export function newSheetName(names: readonly string[]): string {
  let number = 1;
  while (taken(names, `Sheet${number}`)) number += 1;
  return `Sheet${number}`;
}

export function copyName(name: string, names: readonly string[]): string {
  for (let number = 2; ; number += 1) {
    const suffix = ` (${number})`;
    let base = name.slice(0, MAX_SHEET_NAME_UTF16 - suffix.length);
    // Never half of a character that takes two units.
    if (/[\uD800-\uDBFF]$/.test(base)) base = base.slice(0, -1);
    if (!taken(names, base + suffix)) return base + suffix;
  }
}
