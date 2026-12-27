//! Work uses the authenticated People directory, never a second set of teams.
pub mod access;
pub mod catalog;
pub mod contexts;
pub mod delivery;
pub mod items;
pub mod receipt;
pub mod resources;
pub mod rosters;
pub mod team_delete;

pub use team_delete::PgTeamWorkDetach;

pub use achilles_contacts::Caller;
pub use achilles_core::error::ApiError;
use achilles_core::error::{FieldError, is_lock_timeout, is_pool_timeout};
use achilles_core::error_codes::ErrorCode;
pub use items::images::WorkQuotaContributor;
use sqlx::{PgPool, Postgres, Transaction};

pub type Result<T> = std::result::Result<T, ApiError>;

#[must_use]
pub fn invalid(field: &str) -> ApiError {
    ApiError::invalid(vec![FieldError {
        field: field.to_owned(),
        code: "invalid_value".into(),
        message: "Check the value of this field.".into(),
    }])
}

#[must_use]
pub fn missing() -> ApiError {
    ApiError::new(ErrorCode::NotFound)
}
#[must_use]
pub fn denied() -> ApiError {
    ApiError::new(ErrorCode::PermissionDenied)
}
#[must_use]
pub fn conflict() -> ApiError {
    ApiError::new(ErrorCode::Conflict)
}

#[must_use]
pub fn db(error: sqlx::Error) -> ApiError {
    let cause = error.to_string();
    if is_lock_timeout(&cause) || is_pool_timeout(&cause) {
        return ApiError::new(ErrorCode::Unavailable)
            .with_cause(cause)
            .with_retry_after(5);
    }
    if matches!(error, sqlx::Error::RowNotFound) {
        return missing();
    }
    if let Some(e) = error.as_database_error() {
        if e.is_unique_violation()
            || e.is_foreign_key_violation()
            || matches!(e.code().as_deref(), Some("40001" | "40P01"))
        {
            return conflict();
        }
        if e.is_check_violation()
            || matches!(e.code().as_deref(), Some("22007" | "22008" | "22P02"))
        {
            return invalid("/");
        }
    }
    ApiError::new(ErrorCode::Internal).with_cause(cause)
}

/// Every Work transaction installs RLS scope locally. Mutations serialize graph changes per org.
pub async fn begin(
    pool: &PgPool,
    caller: &Caller,
    write: bool,
) -> Result<Transaction<'static, Postgres>> {
    let mut tx = achilles_db::begin_request(pool).await.map_err(db)?;
    sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
        .bind(caller.org_id.to_string())
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    if write {
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 7))")
            .bind(caller.org_id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(db)?;
    }
    caller.recheck(&mut tx).await?;
    Ok(tx)
}

/// Queries order by UUIDv7 and fetch one extra row. The next page starts after the last returned id.
#[derive(serde::Deserialize, Default, utoipa::IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub struct PageQuery {
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

impl PageQuery {
    pub fn bounds(&self) -> Result<(uuid::Uuid, i64)> {
        let cursor = self
            .cursor
            .as_deref()
            .map(|s| uuid::Uuid::parse_str(s).map_err(|_| invalid("cursor")))
            .transpose()?
            .unwrap_or_default();
        let limit = self.limit.unwrap_or(50).min(100);
        if limit == 0 {
            return Err(invalid("limit"));
        }
        Ok((cursor, i64::from(limit)))
    }
}

#[derive(serde::Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Page<T> {
    pub data: Vec<T>,
    pub next_cursor: Option<String>,
}

impl<T> Page<T> {
    pub fn new(mut data: Vec<T>, limit: i64, id: impl Fn(&T) -> String) -> Self {
        let mut next_cursor = None;
        if data.len() > usize::try_from(limit).unwrap_or_default() {
            data.pop();
            next_cursor = data.last().map(id);
        }
        Self { data, next_cursor }
    }
}

pub fn parse_id(value: &str, field: &str) -> Result<uuid::Uuid> {
    uuid::Uuid::parse_str(value).map_err(|_| invalid(field))
}
