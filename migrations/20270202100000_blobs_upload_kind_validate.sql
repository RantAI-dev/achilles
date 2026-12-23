-- Checks the rows that were there before 20270202090000. VALIDATE takes a lock that lets reads and
-- writes of blobs go on.
ALTER TABLE blobs VALIDATE CONSTRAINT ck_blobs_status;
ALTER TABLE blobs VALIDATE CONSTRAINT ck_blobs_upload_kind;
ALTER TABLE blobs VALIDATE CONSTRAINT ck_blobs_multipart_status;
ALTER TABLE blobs VALIDATE CONSTRAINT ck_blobs_sha256_present;
