//! Meeting chat messages and outbox delivery (`meeting.message_created`).

mod outbox;
mod types;

pub use outbox::{
    MeetingOutboxHandler, insert_message_created_event_for_test, register_outbox_handlers,
};
pub use types::MeetingMessage;
