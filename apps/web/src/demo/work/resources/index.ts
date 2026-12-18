import type { WorkRoutes } from '../state';
import { handleCreateCapture } from './captures';
import {
  handleDeleteContextDocument,
  handleLinkContextDocument,
  handleListContextDocuments,
  handlePatchContextDocument,
} from './contextDocs';
import {
  handleAttachItemResourceLink,
  handleListItemResourceLinks,
  handleReverseResourceLinks,
  handleUnlinkItemResourceLink,
} from './links';
import {
  calendarPreference,
  handleBaseWorkItemsSource,
  handleForbiddenBaseWrite,
  handleWorkCalendarMarkers,
} from './projections';
import { handleCreateTimeBlock, handleListTimeBlocks } from './timeBlocks';

/** `/v1` Work connected-resource routes for the in-process demo transport. */
export const RESOURCE_ROUTES: WorkRoutes = [
  [
    '/v1/work-items/:itemId/resource-links',
    true,
    { GET: handleListItemResourceLinks, POST: [handleAttachItemResourceLink, 'json'] },
  ],
  [
    '/v1/work-items/:itemId/resource-links/:linkId',
    true,
    { DELETE: handleUnlinkItemResourceLink },
  ],
  [
    '/v1/work-items/:itemId/time-blocks',
    true,
    { GET: handleListTimeBlocks, POST: [handleCreateTimeBlock, 'json'] },
  ],
  ['/v1/work-resource-links', true, { GET: handleReverseResourceLinks }],
  ['/v1/work-captures', true, { POST: [handleCreateCapture, 'json'] }],
  [
    '/v1/work-contexts/:kind/:id/documents',
    true,
    { GET: handleListContextDocuments, POST: [handleLinkContextDocument, 'json'] },
  ],
  [
    '/v1/work-contexts/:kind/:id/documents/:linkId',
    true,
    { PATCH: [handlePatchContextDocument, 'json'], DELETE: handleDeleteContextDocument },
  ],
  [
    '/v1/base/sources/work/items',
    true,
    {
      GET: handleBaseWorkItemsSource,
      POST: handleForbiddenBaseWrite,
      PUT: handleForbiddenBaseWrite,
      PATCH: handleForbiddenBaseWrite,
      DELETE: handleForbiddenBaseWrite,
    },
  ],
  [
    '/v1/base/sources/work/items/:itemId',
    true,
    {
      POST: handleForbiddenBaseWrite,
      PUT: handleForbiddenBaseWrite,
      PATCH: handleForbiddenBaseWrite,
      DELETE: handleForbiddenBaseWrite,
    },
  ],
  ['/v1/me/work-calendars/:kind/:id', true, {
    GET: ctx => calendarPreference(ctx),
    PUT: ctx => calendarPreference(ctx, true),
    DELETE: ctx => calendarPreference(ctx, false),
  }],
  ['/v1/me/work-calendar-markers', true, { GET: ctx => handleWorkCalendarMarkers(ctx, true) }],
  ['/v1/work-calendar-markers', true, { GET: handleWorkCalendarMarkers }],
];
