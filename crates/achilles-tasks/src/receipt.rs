//! Call only inside a serialized Work write transaction. Check current access again before replay.
use crate::{Caller, Result, conflict, db, invalid};
use serde::{Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, types::Json};
use uuid::Uuid;

pub struct Receipt {
    org: Uuid,
    user: Uuid,
    route: String,
    key: String,
    hash: String,
}

impl Receipt {
    pub fn new(caller: &Caller, route: &str, key: &str, body: &impl Serialize) -> Result<Self> {
        if key.trim().is_empty() || key.len() > 128 {
            return Err(invalid("Idempotency-Key"));
        }
        let value = serde_json::to_value(body).map_err(|_| invalid("/"))?;
        let hash = hex::encode(Sha256::digest(value.to_string().as_bytes()));
        Ok(Self {
            org: caller.org_id,
            user: caller.user_id,
            route: route.into(),
            key: key.into(),
            hash,
        })
    }

    pub async fn replay<T: DeserializeOwned + Send + Unpin + 'static>(
        &self,
        conn: &mut PgConnection,
    ) -> Result<Option<T>> {
        let row: Option<(String, Json<T>)> = sqlx::query_as(
            "SELECT request_hash,response FROM work_command_receipts
            WHERE org_id=$1 AND actor_id=$2 AND route=$3 AND request_key=$4",
        )
        .bind(self.org)
        .bind(self.user)
        .bind(&self.route)
        .bind(&self.key)
        .fetch_optional(conn)
        .await
        .map_err(db)?;
        match row {
            Some((hash, body)) if hash == self.hash => Ok(Some(body.0)),
            Some(_) => Err(conflict()),
            None => Ok(None),
        }
    }

    pub async fn save<T: Serialize + Sync>(&self, conn: &mut PgConnection, body: &T) -> Result<()> {
        sqlx::query("INSERT INTO work_command_receipts(id,org_id,actor_id,route,request_key,request_hash,response)
            VALUES($1,$2,$3,$4,$5,$6,$7)")
          .bind(Uuid::now_v7()).bind(self.org).bind(self.user).bind(&self.route).bind(&self.key)
          .bind(&self.hash).bind(Json(body)).execute(conn).await.map_err(db)?;
        Ok(())
    }
}
