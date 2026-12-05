//! Turns stored message rows into [`Message`]s: attachments, reactions and the quote summary for
//! the reader whose cut is passed in (W2-17). Moved here from `queries.rs` to keep that file under
//! its size limit.

use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::MessageError;
use crate::queries::{RawMessageRow, hydrate_attachments, hydrate_reactions};
use crate::quotes::quote_summaries;
use crate::types::{Message, QuotedMessage};

/// One message with its attachments, reactions and quote, as the reader with cut `cut` sees it.
pub(crate) async fn hydrate_one_message(
    conn: &mut PgConnection,
    row: RawMessageRow,
    cut: i64,
) -> Result<Message, MessageError> {
    let ids = [row.id];
    let mut atts = hydrate_attachments(&mut *conn, &ids).await?;
    let mut rxns = hydrate_reactions(&mut *conn, &ids).await?;
    let quoted_id = row.reply_to_message_id;
    let mut message = row.into_message(
        atts.remove(&ids[0]).unwrap_or_default(),
        rxns.remove(&ids[0]).unwrap_or_default(),
    );
    if let Some(quoted_id) = quoted_id {
        let mut summaries = quote_summaries(conn, &[quoted_id], cut).await?;
        message.quoted_message = Some(
            summaries
                .remove(&quoted_id)
                .unwrap_or_else(QuotedMessage::unavailable),
        );
    }
    Ok(message)
}

/// A page of messages, hydrated in one pass per table, for the reader with cut `cut`.
pub(crate) async fn hydrate_page_messages(
    conn: &mut PgConnection,
    rows: Vec<RawMessageRow>,
    cut: i64,
) -> Result<Vec<Message>, MessageError> {
    let message_ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
    let quoted_ids: Vec<Uuid> = rows.iter().filter_map(|r| r.reply_to_message_id).collect();
    let mut att_map = hydrate_attachments(&mut *conn, &message_ids).await?;
    let mut rxn_map = hydrate_reactions(&mut *conn, &message_ids).await?;
    let quotes = quote_summaries(conn, &quoted_ids, cut).await?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let quote = r.reply_to_message_id.map(|quoted_id| {
                quotes
                    .get(&quoted_id)
                    .cloned()
                    .unwrap_or_else(QuotedMessage::unavailable)
            });
            let atts = att_map.remove(&r.id).unwrap_or_default();
            let rxns = rxn_map.remove(&r.id).unwrap_or_default();
            let mut message = r.into_message(atts, rxns);
            message.quoted_message = quote;
            message
        })
        .collect())
}
