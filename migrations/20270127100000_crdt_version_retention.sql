-- How long automatic document versions stay. One row per organization that wants something other than
-- the default (24 hours, 30 days, 90 days); no row means the default. Named versions are not covered:
-- they stay until a person deletes the document.

-- Fail fast instead of queueing every organization write behind a long transaction. SET LOCAL ends
-- with the migration.
SET LOCAL lock_timeout = '5s';

-- Take the table lock the foreign key needs up front.
LOCK TABLE organizations IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE crdt_version_retention (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    -- Every version stays this long after it stopped being the live state.
    keep_all_hours integer NOT NULL DEFAULT 24,
    -- Then the newest version of each UTC day stays, until the day is this many days ago.
    keep_daily_days integer NOT NULL DEFAULT 30,
    -- Then the newest version of each ISO week stays, until the day is this many days ago.
    keep_weekly_days integer NOT NULL DEFAULT 90,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_crdt_version_retention_org_id UNIQUE (org_id),
    -- Never less than an hour, so a typing mistake cannot delete the version a restore just left.
    CONSTRAINT ck_crdt_version_retention_all
        CHECK (keep_all_hours >= 1 AND keep_all_hours <= keep_daily_days::bigint * 24),
    CONSTRAINT ck_crdt_version_retention_daily CHECK (keep_daily_days <= keep_weekly_days),
    -- Ten years. A pass reads the 5,000 oldest candidates of a document, so fewer days and weeks than
    -- that may keep a version, or it would never get past them.
    CONSTRAINT ck_crdt_version_retention_weekly CHECK (keep_weekly_days <= 3650)
);
