// Socket close routing for a document session: retry, the two meanings of 4429, 4409, and refusals.
import { documentCloseAction } from '../../api/documentClose';
import { classifyEnd } from './endOfSocket';
import { LIMITED_LIVE_MIN_DELAY_MS, type LimitState } from './limit';
import type { RefusalHandlers, SessionCore } from './refusals';
import type { DocRole } from './types';

/** After this many losses of access within the time, no socket follows the next one. */
const REJOINS = 3;
const REJOINS_WITHIN_MS = 60_000;
/** A join as editor that lasted this long shows that the right was real. */
const HELD_MS = 5_000;

export function createSocketEndHandlers(core: SessionCore, limit: LimitState, flows: RefusalHandlers, halvePace: () => void) {
  const { deps, state, next, backoff, restore } = core;
  const { queue } = state;
  let accessLostAt: number[] = [];
  /** When the latest SYNC joined as editor; null when it joined with less. */
  let editorSince: number | null = null;

  function stopCannotSend(): void {
    state.goTo('stopped');
    state.say({ kind: 'cannotSend' });
    core.emit();
  }

  function handleRetryEnd(): void {
    const now = deps.clock.now();
    backoff.onDisconnect(now);
    if (state.everLive) limit.onLiveLost(now);
    if (queue.onRetryEnd().stop) return stopCannotSend();
    state.goTo(state.waitingPhase());
    core.emit();
    next.after(backoff.nextDelay(deps.random), core.startAttempt);
  }

  function handleLimitedEnd(wasJoined: boolean): void {
    const now = deps.clock.now();
    if (wasJoined) {
      halvePace();
      backoff.onDisconnect(now);
      limit.onLiveLost(now);
      if (queue.onRetryEnd().stop) return stopCannotSend();
      state.goTo('reconnecting');
      core.emit();
      const delay = backoff.nextDelay(deps.random, LIMITED_LIVE_MIN_DELAY_MS);
      next.after(delay, core.startAttempt, LIMITED_LIVE_MIN_DELAY_MS);
      return;
    }

    queue.resetConnection();
    if (state.everLive) limit.onLiveLost(now);
    const outcome = limit.onLimitedBeforeSync(now, state.everLive, deps.random);
    if (outcome.action === 'retry') {
      state.goTo(state.waitingPhase());
    } else if (outcome.action === 'grace') {
      state.goTo('reconnecting');
    } else {
      state.goTo('paused');
      state.say({ kind: outcome.action });
    }
    core.emit();
    // After a refused join the whole wait holds; the probes for a free place may be hurried.
    const floor = outcome.action === 'temporarilyUnavailable' ? outcome.delayMs : 0;
    next.after(outcome.delayMs, core.startAttempt, floor);
  }

  /** Who may still read joins again with a fresh copy, as anybody who opens it to read. */
  function handleAccessLost(wasJoined: boolean): void {
    const now = deps.clock.now();
    // A room that refuses again and again also says editor in each SYNC: only the time tells a raise apart.
    const held = wasJoined && editorSince !== null && now - editorSince >= HELD_MS;
    const earlier = held ? [] : accessLostAt.filter((at) => now - at < REJOINS_WITHIN_MS);
    accessLostAt = [...earlier, now];
    const rejoins = wasJoined && accessLostAt.length <= REJOINS;
    flows.refuse({ kind: 'accessLost', canRead: true }, rejoins ? 'join' : 'readOnly');
  }

  function routeClose(code: number, errorCode: string | null, wasJoined: boolean): void {
    if (code === 4409) {
      const action = documentCloseAction(
        { code, error: errorCode },
        { restoredHere: restore.isRunning, hasUnsavedEdits: queue.size > 0 },
      );
      if (action && 'refetch' in action) return flows.refetch();
      if (action && 'reload' in action) return flows.conflict();
    }

    const kind = classifyEnd({ code, error: errorCode });
    if (kind === 'retry') handleRetryEnd();
    else if (kind === 'limited') handleLimitedEnd(wasJoined);
    else if (kind === 'refetch') flows.refetch();
    else if (kind === 'conflict') flows.conflict();
    else if (kind === 'forbidden') handleAccessLost(wasJoined);
    else if (kind === 'unauthenticated') void flows.unauthenticated();
    else flows.refuse({ kind: 'changeRefused', why: kind }, 'readOnly');
  }

  const forgetLosses = (): void => {
    accessLostAt = [];
  };

  const joinedAs = (role: DocRole): void => {
    editorSince = role === 'editor' ? deps.clock.now() : null;
  };

  return { handleRetryEnd, routeClose, forgetLosses, joinedAs };
}
