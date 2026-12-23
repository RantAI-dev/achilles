-- Checks the rows that were there before 20270202090000. VALIDATE takes a lock that lets reads and
-- writes of blobs go on. One statement, so the table is read once.

-- The timeout of the migration before ended with it. A vacuum or an index build on blobs holds the
-- same lock, and the deploy must not wait for one without end: after 5 s nothing is changed, so run
-- `achilles-server migrate` again.
SET LOCAL lock_timeout = '5s';

ALTER TABLE blobs
    VALIDATE CONSTRAINT ck_blobs_status,
    VALIDATE CONSTRAINT ck_blobs_upload_kind,
    VALIDATE CONSTRAINT ck_blobs_multipart_status,
    VALIDATE CONSTRAINT ck_blobs_sha256_present;
