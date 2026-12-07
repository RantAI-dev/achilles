-- W3-6: lobby, host controls and the calendar conference hook (docs/calendar-meetings.md "Meetings").

-- pending: the lobby is on and this person has not asked to join yet. waiting: asked, listed in the
-- host's lobby. A join while pending or waiting moves the row to waiting and mints no token.
ALTER TABLE meeting_participants DROP CONSTRAINT ck_meeting_participants_admission_state;
ALTER TABLE meeting_participants ADD CONSTRAINT ck_meeting_participants_admission_state
    CHECK (admission_state IN ('admitted', 'pending', 'waiting', 'rejected'));

-- One meeting per calendar event or recurring series while it can still run; a cancelled (ended)
-- one frees the event, so it can be provisioned again with a new id.
CREATE UNIQUE INDEX uq_meetings_org_id_calendar_event_id
    ON meetings (org_id, calendar_event_id)
    WHERE calendar_event_id IS NOT NULL AND status <> 'ended';

-- LiveMeetingAvailability reads connected rows by person.
CREATE INDEX idx_meeting_participants_participant_org_id_user_id_connected
    ON meeting_participants (participant_org_id, user_id)
    WHERE connected_at IS NOT NULL;
