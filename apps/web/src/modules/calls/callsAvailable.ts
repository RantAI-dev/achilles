import type { Access } from '../../api/access';

/**
 * True when chat, meetings and calls all answer from one door. A call must not mix a server
 * conversation with a demo media stage (or the reverse), so a split route hides the calls UI.
 */
export function callsAvailable(access: Pick<Access, 'route' | 'canAccess'>): boolean {
  const calls = access.route('calls');
  return (
    access.canAccess('chat') &&
    calls !== 'hidden' &&
    calls === access.route('chat') &&
    calls === access.route('meetings')
  );
}
