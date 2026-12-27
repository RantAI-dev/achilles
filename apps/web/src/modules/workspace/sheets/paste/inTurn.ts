/** Actions of the model one after another, also when some of them take their time. */
import type { ActionResult, ActionReturn } from '../model/types';

/**
 * `steps` calls one action for each value it gives, and is asked for the next one only when that
 * action is done, so it can look at the sheet as it is then. The first that is not done ends it.
 */
export function inTurn(steps: Iterator<ActionReturn>): ActionReturn {
  for (let next = steps.next(); !next.done; next = steps.next()) {
    const result = next.value;
    if (result instanceof Promise) return result.then((later: ActionResult) => ('done' in later ? inTurn(steps) : later));
    if (!('done' in result)) return result;
  }
  return { done: true };
}
