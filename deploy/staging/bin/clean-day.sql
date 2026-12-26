-- What clean-day-collect.sh asks the database about one day: counts and times, nothing that names anybody.
-- psql fills in day_start, day_end, collected_at, and compared_start: the start of the earlier day that
-- the containers are compared with. A restart since then needs the joins of the 24 hours before it. Their
-- times keep the fraction of a second: rounded up, a join just before a restart would come after it.
--
-- A recording counts as ready on the day it became ready: nothing writes to the row after that, and
-- with its end as well one that ends before midnight would count on two days.
SELECT json_build_object(
  'collected', true,
  'meetingsHeld', COALESCE((
    SELECT COUNT(*) FROM (
      SELECT DISTINCT meeting_id, session_number
      FROM meeting_participant_sessions
      WHERE joined_at >= :'day_start'::timestamptz AND joined_at < :'day_end'::timestamptz
    ) s
  ), 0),
  'openMeetingStartEpochs', COALESCE((
    SELECT json_agg(EXTRACT(EPOCH FROM started_at) ORDER BY started_at)
    FROM meetings
    WHERE status = 'live' AND started_at IS NOT NULL
  ), '[]'::json),
  'sessionJoinEpochs', COALESCE((
    SELECT json_agg(e ORDER BY e) FROM (
      SELECT EXTRACT(EPOCH FROM joined_at) AS e
      FROM meeting_participant_sessions
      WHERE joined_at >= (:'compared_start'::timestamptz - interval '24 hours')
      -- A call has no such row, and unlike a meeting it keeps its start when it has ended.
      UNION SELECT EXTRACT(EPOCH FROM started_at)
      FROM meetings
      WHERE kind = 'call' AND started_at >= (:'compared_start'::timestamptz - interval '24 hours')
    ) s
  ), '[]'::json),
  -- Not only until the end of the day: one that failed on it can be deleted before the collection.
  'recordingsDeleted', (
    SELECT COUNT(*) FROM audit_logs
    WHERE action = 'meeting.recording_deleted' AND created_at >= :'day_start'::timestamptz
  ),
  'recordingsStarted', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE started_at >= :'day_start'::timestamptz AND started_at < :'day_end'::timestamptz
  ), 0),
  'recordingsReady', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE status = 'ready'
      AND updated_at >= :'day_start'::timestamptz AND updated_at < :'day_end'::timestamptz
  ), 0),
  'recordingsFailed', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE status = 'failed' AND started_at < :'day_end'::timestamptz
      AND ((ended_at >= :'day_start'::timestamptz AND ended_at < :'day_end'::timestamptz)
        OR (updated_at >= :'day_start'::timestamptz AND updated_at < :'day_end'::timestamptz))
  ), 0),
  'recordingsOpen', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE status NOT IN ('ready', 'failed') AND started_at < :'day_end'::timestamptz
  ), 0),
  'recordingsOpenStale', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE status NOT IN ('ready', 'failed') AND started_at < :'day_end'::timestamptz
      AND started_at < (:'collected_at'::timestamptz - interval '6 hours')
  ), 0),
  'recordingsWithoutFile', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings r
    LEFT JOIN blobs b ON b.org_id = r.org_id AND b.id = r.blob_id
    WHERE r.status = 'ready' AND r.started_at < :'day_end'::timestamptz
      AND ((r.ended_at >= :'day_start'::timestamptz AND r.ended_at < :'day_end'::timestamptz)
        OR (r.updated_at >= :'day_start'::timestamptz AND r.updated_at < :'day_end'::timestamptz))
      AND (r.blob_id IS NULL OR b.id IS NULL OR r.size_bytes IS NULL OR r.size_bytes <= 0 OR b.status <> 'ready')
  ), 0),
  'longestDurationSeconds', COALESCE((
    SELECT MAX(duration_seconds) FROM meeting_recordings
    WHERE started_at < :'day_end'::timestamptz
      AND (status NOT IN ('ready', 'failed')
        OR (ended_at >= :'day_start'::timestamptz AND ended_at < :'day_end'::timestamptz)
        OR (updated_at >= :'day_start'::timestamptz AND updated_at < :'day_end'::timestamptz))
  ), 0),
  'byBackend', COALESCE((
    SELECT json_agg(row_to_json(t) ORDER BY t.backend) FROM (
      SELECT
        r.recorder_backend AS backend,
        COUNT(*) FILTER (WHERE r.started_at >= :'day_start'::timestamptz AND r.started_at < :'day_end'::timestamptz) AS started,
        COUNT(*) FILTER (WHERE r.status = 'ready' AND r.updated_at >= :'day_start'::timestamptz AND r.updated_at < :'day_end'::timestamptz) AS ready,
        COUNT(*) FILTER (WHERE r.status = 'failed' AND ((r.ended_at >= :'day_start'::timestamptz AND r.ended_at < :'day_end'::timestamptz) OR (r.updated_at >= :'day_start'::timestamptz AND r.updated_at < :'day_end'::timestamptz))) AS failed,
        COUNT(*) FILTER (WHERE r.status NOT IN ('ready', 'failed')) AS open,
        COUNT(*) FILTER (WHERE r.status NOT IN ('ready', 'failed') AND r.started_at < (:'collected_at'::timestamptz - interval '6 hours')) AS "openStale",
        COUNT(*) FILTER (WHERE r.status = 'ready' AND ((r.ended_at >= :'day_start'::timestamptz AND r.ended_at < :'day_end'::timestamptz) OR (r.updated_at >= :'day_start'::timestamptz AND r.updated_at < :'day_end'::timestamptz)) AND (r.blob_id IS NULL OR b.id IS NULL OR r.size_bytes IS NULL OR r.size_bytes <= 0 OR b.status <> 'ready')) AS "withoutFile",
        COALESCE(MAX(r.duration_seconds), 0) AS "longestDurationSeconds"
      FROM meeting_recordings r
      LEFT JOIN blobs b ON b.org_id = r.org_id AND b.id = r.blob_id
      WHERE r.started_at < :'day_end'::timestamptz
        AND (r.status NOT IN ('ready', 'failed')
          OR (r.ended_at >= :'day_start'::timestamptz AND r.ended_at < :'day_end'::timestamptz)
          OR (r.updated_at >= :'day_start'::timestamptz AND r.updated_at < :'day_end'::timestamptz))
      GROUP BY r.recorder_backend
    ) t
  ), '[]'::json)
);
