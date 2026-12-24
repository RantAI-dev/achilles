// Whether this page keeps its devices off after a reconnect until the server has said what is recorded.
import { registerStoreReset } from '../../../store/resetRegistry';

const holds = new Map<string, boolean>();
const keyOf = (epoch: number, meetingId: string): string => `${epoch}:${meetingId}`;

/** Called with each join answer and each fetched meeting; the last one counts. */
export function noteReconnectHold(epoch: number, meetingId: string, answer: object | null | undefined): void {
  if (!answer) return;
  // A server that does not send the field asks for the hold.
  holds.set(keyOf(epoch, meetingId), (answer as { holdDevicesAfterReconnect?: boolean }).holdDevicesAfterReconnect !== false);
}

export function holdsAfterReconnect(epoch: number, meetingId: string): boolean {
  return holds.get(keyOf(epoch, meetingId)) ?? true;
}

registerStoreReset(() => holds.clear());
