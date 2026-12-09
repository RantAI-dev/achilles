import {
  handleArchiveRoom,
  handleCreateRoom,
  handleGetRoom,
  handleListRooms,
  handlePatchRoom,
  handleUnarchiveRoom,
} from './calendarRooms';
import { handleRoomAvailability, handleRoomTimeline } from './calendarRoomBookings';
import {
  handleAttachRoomMedia,
  handleDownloadRoomMedia,
  handleListRoomMedia,
  handleRemoveRoomMedia,
  handleReorderRoomMedia,
} from './calendarRoomMedia';
import type { RequestContext } from './auth';

type RouteHandler = (ctx: RequestContext) => Response | Promise<Response>;

/**
 * `[pattern, caller, methods]` rows for the rooms routes, in match order: static paths before `:roomId`,
 * and `media/reorder` before `media/:mediaId`. `transport.ts` turns them into routes; `'json'` marks
 * axum's `Json` extractor.
 */
export const CALENDAR_ROOM_ROUTE_SPECS: [string, boolean, Record<string, RouteHandler | [RouteHandler, 'json']>][] = [
  ['/v1/calendar/rooms', true, { GET: handleListRooms, POST: handleCreateRoom }],
  ['/v1/calendar/rooms/availability', true, { POST: handleRoomAvailability }],
  ['/v1/calendar/rooms/timeline', true, { GET: handleRoomTimeline }],
  ['/v1/calendar/rooms/:roomId', true, { GET: handleGetRoom, PATCH: handlePatchRoom }],
  ['/v1/calendar/rooms/:roomId/archive', true, { POST: handleArchiveRoom }],
  ['/v1/calendar/rooms/:roomId/unarchive', true, { POST: handleUnarchiveRoom }],
  [
    '/v1/calendar/rooms/:roomId/media',
    true,
    { GET: handleListRoomMedia, POST: [handleAttachRoomMedia, 'json'] },
  ],
  ['/v1/calendar/rooms/:roomId/media/reorder', true, { POST: [handleReorderRoomMedia, 'json'] }],
  ['/v1/calendar/rooms/:roomId/media/:mediaId', true, { DELETE: handleRemoveRoomMedia }],
  ['/v1/calendar/rooms/:roomId/media/:mediaId/download', true, { GET: handleDownloadRoomMedia }],
];
