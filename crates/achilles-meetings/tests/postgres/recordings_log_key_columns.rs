//! What `meeting_recording_log_keys` may hold: a salt and the id of the master key, never a key.

use achilles_meetings::LogKeyring;
use achilles_meetings::recordings_for_test::{NewRecording, insert_starting_rust};
use base64ct::{Base64, Encoding};
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_support::setup_live_meeting;

const TABLE: &str = "meeting_recording_log_keys";

/// Name and type of every column of the table, in table order.
async fn columns(pool: &PgPool) -> Vec<(String, String)> {
    sqlx::query_as(
        "SELECT column_name::text, data_type::text FROM information_schema.columns \
         WHERE table_schema = current_schema() AND table_name = $1 \
         ORDER BY ordinal_position",
    )
    .bind(TABLE)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Every text form of the row: the row as JSON, each column as text, and each `bytea` column as
/// hex, base64 and the escape form.
async fn row_texts(pool: &PgPool, recording_id: Uuid) -> Vec<String> {
    let row_json: String = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT row_to_json(k)::text FROM {TABLE} k WHERE recording_id = $1"
    )))
    .bind(recording_id)
    .fetch_one(pool)
    .await
    .unwrap();
    let mut texts: Vec<String> = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT v.value FROM {TABLE} k, jsonb_each_text(to_jsonb(k)) v WHERE k.recording_id = $1"
    )))
    .bind(recording_id)
    .fetch_all(pool)
    .await
    .unwrap();
    texts.push(row_json);
    for (column, data_type) in columns(pool).await {
        if data_type != "bytea" {
            continue;
        }
        let forms: (String, String, String) = sqlx::query_as(AssertSqlSafe(format!(
            "SELECT encode({column}, 'hex'), translate(encode({column}, 'base64'), E'\\n', ''), \
                    encode({column}, 'escape') \
             FROM {TABLE} WHERE recording_id = $1"
        )))
        .bind(recording_id)
        .fetch_one(pool)
        .await
        .unwrap();
        texts.extend([forms.0, forms.1, forms.2]);
    }
    texts
}

/// Whether `secret` is in one of the texts as hex, as base64 or as escaped `bytea` text.
async fn holds(pool: &PgPool, texts: &[String], secret: &[u8; 32]) -> bool {
    let hex: String = secret.iter().map(|byte| format!("{byte:02x}")).collect();
    let base64 = Base64::encode_string(secret);
    let base64 = base64.trim_end_matches('=');
    let escaped: String = sqlx::query_scalar("SELECT encode($1, 'escape')")
        .bind(secret.as_slice())
        .fetch_one(pool)
        .await
        .unwrap();
    texts.iter().any(|text| {
        text.to_ascii_lowercase().contains(&hex)
            || text.contains(base64)
            || text.contains(&escaped)
            || text.contains(&escaped.replace('\\', "\\\\"))
    })
}

#[tokio::test]
async fn the_log_key_table_has_exactly_the_reviewed_columns() {
    let db = TestDb::new().await;
    let expected = [
        ("recording_id", "uuid"),
        ("org_id", "uuid"),
        ("key_salt", "bytea"),
        ("master_key_id", "text"),
        ("created_at", "timestamp with time zone"),
        ("updated_at", "timestamp with time zone"),
    ]
    .map(|(name, data_type)| (name.to_owned(), data_type.to_owned()));

    assert_eq!(
        columns(&db.pool).await,
        expected,
        "the columns of {TABLE} changed: check that a new or changed column holds no key \
         material, then extend the list in this test"
    );
}

#[tokio::test]
async fn the_log_key_row_of_a_rust_start_holds_no_key() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let master_key: [u8; 32] = std::array::from_fn(|i| 0xa0 + u8::try_from(i).unwrap());
    let keyring = LogKeyring::from_base64(&Base64::encode_string(&master_key)).unwrap();
    let id = Uuid::now_v7();
    let salt = keyring.new_salt().unwrap();
    let log_key = keyring.log_key(id, &salt, keyring.master_key_id()).unwrap();

    let mut tx = db.pool.begin().await.unwrap();
    let inserted = insert_starting_rust(
        &mut tx,
        &NewRecording {
            id,
            org_id: fix.org_id,
            meeting_id: fix.meeting_id,
            session_number: fix.session_number,
            livekit_room_name: fix.room_name.clone(),
            started_by: Some(fix.host_id),
        },
        &salt,
        keyring.master_key_id(),
    )
    .await
    .unwrap();
    assert!(inserted, "expected the rust recording to start");
    tx.commit().await.unwrap();

    let texts = row_texts(&db.pool, id).await;
    assert!(
        !holds(&db.pool, &texts, &master_key).await,
        "the row holds the master key"
    );
    assert!(
        !holds(&db.pool, &texts, log_key.expose_raw_bytes()).await,
        "the row holds the log key of the recording"
    );

    let (stored_salt, stored_key_id): (Vec<u8>, String) = sqlx::query_as(AssertSqlSafe(format!(
        "SELECT key_salt, master_key_id FROM {TABLE} WHERE recording_id = $1"
    )))
    .bind(id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(stored_salt.len(), 32);
    assert_eq!(stored_key_id, keyring.master_key_id());
}
