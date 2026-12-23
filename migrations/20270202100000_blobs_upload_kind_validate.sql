-- Checks the rows that were there before 20270202090000. VALIDATE takes a lock that lets reads and
-- writes of blobs go on. One statement, so the table is read once.
ALTER TABLE blobs
    VALIDATE CONSTRAINT ck_blobs_status,
    VALIDATE CONSTRAINT ck_blobs_upload_kind,
    VALIDATE CONSTRAINT ck_blobs_multipart_status,
    VALIDATE CONSTRAINT ck_blobs_sha256_present;
