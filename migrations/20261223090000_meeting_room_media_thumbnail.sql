-- A small copy of a room photo that the browser makes before the upload, so a list of rooms shows
-- covers without fetching the full images (up to 10 MiB each). NULL for videos and for photos added
-- without one; the download route then serves the full image. The thumbnail is an ordinary ready
-- blob of the same org, so the (org_id, id) foreign key keeps it in the room's org, and the blob
-- reclaim job keeps it while this row points at it.
ALTER TABLE meeting_room_media ADD COLUMN thumbnail_blob_id uuid NULL;
ALTER TABLE meeting_room_media ADD CONSTRAINT fk_meeting_room_media_thumbnail_blob
    FOREIGN KEY (org_id, thumbnail_blob_id) REFERENCES blobs (org_id, id);
ALTER TABLE meeting_room_media ADD CONSTRAINT ck_meeting_room_media_thumbnail
    CHECK (thumbnail_blob_id IS NULL OR (kind = 'image' AND thumbnail_blob_id <> blob_id));
-- Backs the foreign key, so deleting a blob does not scan every room's media.
CREATE INDEX idx_meeting_room_media_org_id_thumbnail_blob_id
    ON meeting_room_media (org_id, thumbnail_blob_id) WHERE thumbnail_blob_id IS NOT NULL;
