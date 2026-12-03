-- W1-5: shared blob storage (docs/ARCHITECTURE.md §4.3, §6.3). One row per uploaded file; the bytes
-- live in S3. A browser uploads to the staging key uploads/{org_id}/{id}; on complete the server
-- copies it to the final key in storage_key (blobs/{org_id}/{id}/{attempt}), which no presigned PUT
-- ever names, verifies the copy, and marks the row ready. Access is granted through
-- permission_tuples (object type 'blob'), never by columns here.
CREATE TABLE blobs (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    -- The digest the uploader declared, verified by the server against the final copy.
    sha256 bytea NOT NULL,
    -- Bytes. The upper limit is ACHILLES_BLOB_MAX_SIZE_BYTES, so later uses (recordings, Drive) need
    -- no migration to raise it.
    size bigint NOT NULL,
    content_type text NOT NULL,
    filename text NOT NULL,
    -- NULL once the user row is gone, and for blobs the server writes itself (Track E .eml files).
    uploaded_by uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    status text NOT NULL,
    -- The final key; NULL until the blob is ready.
    storage_key text NULL,
    -- The upload deadline: complete is refused after it.
    expires_at timestamptz NOT NULL,
    uploaded_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_blobs_ids_not_nil
        CHECK (id <> '00000000-0000-0000-0000-000000000000'::uuid
           AND org_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT ck_blobs_sha256 CHECK (octet_length(sha256) = 32),
    CONSTRAINT ck_blobs_size CHECK (size > 0),
    CONSTRAINT ck_blobs_content_type CHECK (char_length(content_type) BETWEEN 1 AND 255),
    CONSTRAINT ck_blobs_filename CHECK (char_length(filename) BETWEEN 1 AND 255),
    CONSTRAINT ck_blobs_status CHECK (status IN ('pending', 'ready')),
    CONSTRAINT ck_blobs_ready_uploaded_at CHECK ((status = 'ready') = (uploaded_at IS NOT NULL)),
    CONSTRAINT ck_blobs_ready_storage_key CHECK ((status = 'ready') = (storage_key IS NOT NULL)),
    CONSTRAINT uq_blobs_storage_key UNIQUE (storage_key)
);

CREATE INDEX idx_blobs_org_id_created_at ON blobs (org_id, created_at);
