//! The retention rule of file versions, in one place, so that the pass and the deleting
//! transaction cannot disagree about it.

/// The versions of one file that the rule no longer keeps, as `r` with the version's `id`,
/// `version_number`, `blob_id` and `thumbnail_blob_id`. The arguments are SQL: the organization,
/// the file and its current version. The query ends in its `WHERE`, so a caller may add to it.
///
/// The current version, pinned ones and those that were never superseded are not candidates at
/// all. The others take their places by number, the newest first, whatever their age. The first
/// hundred stay for 30 days after they were superseded, and a version unpinned less than 24 hours
/// ago stays wherever it stands, so that a wrong click can be undone.
macro_rules! expired_versions {
    ($org:literal, $asset:literal, $current:literal) => {
        concat!(
            "SELECT r.id, r.version_number, r.blob_id, r.thumbnail_blob_id FROM ( \
                 SELECT v.id, v.version_number, v.blob_id, v.thumbnail_blob_id, \
                        v.superseded_at, v.unpinned_at, \
                        row_number() OVER (ORDER BY v.version_number DESC) AS place \
                 FROM workspace_file_versions v \
                 WHERE v.org_id = ",
            $org,
            " AND v.asset_id = ",
            $asset,
            " AND NOT v.is_pinned \
              AND v.superseded_at IS NOT NULL \
              AND v.id IS DISTINCT FROM ",
            $current,
            ") r \
             WHERE (r.place > 100 OR r.superseded_at <= now() - interval '30 days') \
               AND (r.unpinned_at IS NULL OR r.unpinned_at <= now() - interval '24 hours')"
        )
    };
}

pub(super) use expired_versions;
