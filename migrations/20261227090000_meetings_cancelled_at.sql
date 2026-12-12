-- Cancelling a calendar event lets its live meeting finish, and then the meeting ends for good
-- (docs/calendar-meetings.md "Meetings"). Null on every meeting whose event still stands.
-- No CHECK against 'idle': the previous server version still writes 'idle' when a meeting closes, and
-- a failed write there would leave the meeting live forever after a rollback.
ALTER TABLE meetings ADD COLUMN cancelled_at timestamptz NULL;
