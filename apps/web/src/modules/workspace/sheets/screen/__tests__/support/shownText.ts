/** The stand-in text functions, with the names a screen shows for sheets (R8 of docs/sheets.md). */
import { StandInText } from './standInText';

export class ShownText extends StandInText {
  shownNames = (): ReadonlyMap<string, string> => {
    const taken = new Set<string>();
    return new Map(
      this.structure.sheets.map(([id, sheet]) => {
        const stored = sheet.name ?? 'Sheet';
        let name = stored;
        for (let number = 2; taken.has(name.toLowerCase()); number += 1) name = `${stored} (${number})`;
        taken.add(name.toLowerCase());
        return [id, name];
      }),
    );
  };
}
