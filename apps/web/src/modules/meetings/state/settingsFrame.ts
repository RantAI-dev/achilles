// The `meeting.settings_changed` socket frame: sent to every participant row (host included, in
// every admission state) when `isChatEnabled` changes via `PATCH /v1/meetings/{id}`.

import { asRecord } from '../../../lib/frameRecord';

export interface MeetingSettingsFrame {
  meetingId: string;
  isChatEnabled: boolean;
}

/** Returns the settings change a `meeting.settings_changed` frame carries, or `null` for any other frame. */
export function parseMeetingSettingsFrame(frame: unknown): MeetingSettingsFrame | null {
  const obj = asRecord(frame);
  if (!obj || obj.type !== 'event') return null;
  const event = asRecord(obj.event);
  if (!event || event.type !== 'meeting.settings_changed') return null;
  const data = asRecord(event.data);
  if (!data || typeof data.meetingId !== 'string' || data.meetingId.length === 0) return null;
  if (typeof data.isChatEnabled !== 'boolean') return null;
  return {
    meetingId: data.meetingId,
    isChatEnabled: data.isChatEnabled,
  };
}
