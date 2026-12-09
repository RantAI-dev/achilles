-- Photos and short videos of a meeting room. The bytes are ordinary blobs (W1-5): an admin uploads
-- through POST /v1/blobs, then attaches the ready blob to a room. A row references the room and the
-- blob through (org_id, id), so media can never point at another org's room or blob.

-- The media type the server read from the first bytes of the object on complete, or NULL when it is
-- none of the types it recognises (and for every blob completed before this migration). Room media
-- accepts a blob only when this equals content_type, because S3 serves the object with content_type.
ALTER TABLE blobs ADD COLUMN detected_type text NULL;
ALTER TABLE blobs ADD CONSTRAINT ck_blobs_detected_type CHECK (char_length(detected_type) BETWEEN 1 AND 255);
ALTER TABLE blobs ADD CONSTRAINT uq_blobs_org_id_id UNIQUE (org_id, id);

CREATE TABLE meeting_room_media (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    room_id uuid NOT NULL,
    blob_id uuid NOT NULL,
    kind text NOT NULL,
    -- 0-based and gap-free per room; the cover is the image with the lowest position.
    position integer NOT NULL,
    created_by uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    -- Rooms are archived, never deleted, so this has no cascade, the same as room_bookings.
    CONSTRAINT fk_meeting_room_media_room
        FOREIGN KEY (org_id, room_id) REFERENCES meeting_rooms (org_id, id),
    CONSTRAINT fk_meeting_room_media_blob
        FOREIGN KEY (org_id, blob_id) REFERENCES blobs (org_id, id),
    CONSTRAINT ck_meeting_room_media_kind CHECK (kind IN ('image', 'video')),
    CONSTRAINT ck_meeting_room_media_position CHECK (position >= 0),
    CONSTRAINT uq_meeting_room_media_room_id_blob_id UNIQUE (room_id, blob_id),
    -- Checked at the end of each statement, so one UPDATE can permute positions; writers lock the
    -- room row first, so two writers never race on the same position.
    CONSTRAINT uq_meeting_room_media_room_id_position
        UNIQUE (room_id, position) DEFERRABLE INITIALLY IMMEDIATE
);

CREATE INDEX idx_meeting_room_media_org_id_room_id ON meeting_room_media (org_id, room_id);
-- Backs the blob foreign key, so deleting an org's blobs does not scan every room's media.
CREATE INDEX idx_meeting_room_media_org_id_blob_id ON meeting_room_media (org_id, blob_id);
