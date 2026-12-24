import type { RequestContext } from './auth';
import { handleLiveKitWebhook } from './livekitWebhook';
import {
  handleDeleteRecording,
  handleDownloadRecording,
  handleListRecordings,
  handleStartRecording,
  handleStopRecording,
} from './meetingRecordings';
import { handleListMeetingMessages, handleSendMeetingMessage } from './meetingMessages';
import { handleAddParticipants } from './meetingsInvite';
import { handleCreateMeeting, handleGetMeeting, handleJoinMeeting, handleListMeetings } from './meetings';
import {
  handleAdmitParticipant,
  handleDenyParticipant,
  handleEndMeeting,
  handleKickParticipant,
  handleMuteAll,
  handleMuteParticipant,
  handleUpdateMeetingSettings,
} from './meetingsHost';
import { handlePutRecordingConsent } from './meetingRecordingConsent';

type RouteHandler = (ctx: RequestContext) => Response | Promise<Response>;

/** `[pattern, caller, methods]` rows that `transport.ts` turns into routes; `'json'` marks axum's `Json` extractor. */
export const MEETING_ROUTE_SPECS: [string, boolean, Record<string, RouteHandler | [RouteHandler, 'json']>][] = [
  ['/v1/meetings', true, { GET: handleListMeetings, POST: [handleCreateMeeting, 'json'] }],
  ['/v1/meetings/:id', true, { GET: handleGetMeeting, PATCH: [handleUpdateMeetingSettings, 'json'] }],
  ['/v1/meetings/:id/join', true, { POST: handleJoinMeeting }],
  ['/v1/meetings/:id/participants', true, { POST: [handleAddParticipants, 'json'] }],
  ['/v1/meetings/:id/participants/:userId/admit', true, { POST: handleAdmitParticipant }],
  ['/v1/meetings/:id/participants/:userId/deny', true, { POST: handleDenyParticipant }],
  ['/v1/meetings/:id/participants/:userId/kick', true, { POST: handleKickParticipant }],
  ['/v1/meetings/:id/participants/:userId/mute', true, { POST: handleMuteParticipant }],
  ['/v1/meetings/:id/mute-all', true, { POST: handleMuteAll }],
  ['/v1/meetings/:id/end', true, { POST: handleEndMeeting }],
  ['/v1/meetings/:id/messages', true, { GET: handleListMeetingMessages, POST: handleSendMeetingMessage }],
  ['/v1/meetings/:id/recordings', true, { GET: handleListRecordings, POST: handleStartRecording }],
  ['/v1/meetings/:id/recordings/:recordingId/stop', true, { POST: handleStopRecording }],
  ['/v1/meetings/:id/recordings/:recordingId/download', true, { GET: handleDownloadRecording }],
  ['/v1/meetings/:id/recordings/:recordingId/consent', true, { PUT: handlePutRecordingConsent }],
  ['/v1/meetings/:id/recordings/:recordingId', true, { DELETE: handleDeleteRecording }],
  ['/internal/webhooks/livekit', false, { POST: handleLiveKitWebhook }],
];
