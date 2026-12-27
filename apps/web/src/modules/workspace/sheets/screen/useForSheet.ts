/** A menu or dialog that is open for one sheet: gone for good once that sheet is not shown or not editable. */
import { useLayoutEffect, useState } from 'react';
import type { Controller } from './controller';

export function useForSheet<T>(controller: Controller): [T | null, (value: T | null) => void] {
  const [held, setHeld] = useState<{ sheet: string; value: T } | null>(null);
  const stale = held !== null && (held.sheet !== controller.sheetId || controller.readOnly);
  useLayoutEffect(() => {
    if (!stale) return;
    setHeld(null);
    controller.after.focusGrid = true;
    controller.emit();
  });
  return [stale ? null : (held?.value ?? null), (value) => setHeld(value === null ? null : { sheet: controller.sheetId, value })];
}
