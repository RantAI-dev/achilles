//! Resolves source-module access and live titles through the owning module's ACL helpers.
use std::sync::Arc;

use achilles_calendar::EventService;
use achilles_contacts::Caller;
use achilles_meetings::{Caller as MeetingCaller, MeetingService, livekit::NoopMediaPlane};
use achilles_message::{Caller as MessageCaller, MessageService};
use achilles_tasks::resources::ResourceRef;
use achilles_workspace::WorkspaceCaller;
use tokio::sync::Notify;
use uuid::Uuid;

use crate::org::OrgState;

#[derive(Debug, Clone)]
pub(crate) struct ResolvedSource {
    pub title: String,
}

pub(crate) struct SourceResolver<'a> {
    state: &'a OrgState,
    caller: &'a Caller,
}

impl<'a> SourceResolver<'a> {
    pub(crate) const fn new(state: &'a OrgState, caller: &'a Caller) -> Self {
        Self { state, caller }
    }

    /// Returns live source metadata only when the caller can currently read that source.
    pub(crate) async fn resolve(&self, source: &ResourceRef) -> Option<ResolvedSource> {
        match source.source_module.as_str() {
            "workspace" => {
                let id = Uuid::parse_str(&source.resource_id).ok()?;
                self.resolve_asset(id).await
            }
            "chat" => self.resolve_chat(source).await,
            "meetings" => self.resolve_meeting(source).await,
            "calendar" => self.resolve_calendar(source).await,
            // Mail and Base data have no server-side capability here; fail closed.
            _ => None,
        }
    }

    pub(crate) async fn resolve_asset(&self, asset_id: Uuid) -> Option<ResolvedSource> {
        let workspace_caller = WorkspaceCaller {
            user_id: self.caller.user_id,
            org_id: self.caller.org_id,
            role: self.caller.role,
            request_id: self.caller.request_id.clone(),
        };
        let view = self
            .state
            .workspace_service()
            .get_asset(&workspace_caller, asset_id)
            .await
            .ok()?;
        if view.trashed_at.is_some() {
            return None;
        }
        Some(ResolvedSource { title: view.title })
    }

    async fn resolve_chat(&self, source: &ResourceRef) -> Option<ResolvedSource> {
        let service = MessageService::new(
            self.state.pool().clone(),
            Arc::clone(self.state.perm()),
            Arc::new(Notify::new()),
        );
        let caller = MessageCaller {
            user_id: self.caller.user_id,
            org_id: self.caller.org_id,
            role: self.caller.role,
            request_id: self.caller.request_id.clone(),
        };
        let resource_id = Uuid::parse_str(&source.resource_id).ok()?;

        if source.resource_type == "message" {
            let conversation_id: Uuid = sqlx::query_scalar(
                "SELECT conversation_id FROM messages WHERE org_id = $1 AND id = $2",
            )
            .bind(self.caller.org_id)
            .bind(resource_id)
            .fetch_optional(self.state.pool())
            .await
            .ok()
            .flatten()?;
            let _ = service
                .get_message(&caller, conversation_id, resource_id)
                .await
                .ok()?;
            let conversation = service
                .get_conversation(&caller, conversation_id)
                .await
                .ok()?;
            return Some(ResolvedSource {
                title: chat_title(&conversation),
            });
        }

        let conversation = service.get_conversation(&caller, resource_id).await.ok()?;
        if source.part_type.is_some() {
            let part_id = Uuid::parse_str(source.part_id.as_deref()?).ok()?;
            let _ = service
                .get_message(&caller, resource_id, part_id)
                .await
                .ok()?;
        }
        Some(ResolvedSource {
            title: chat_title(&conversation),
        })
    }

    async fn resolve_meeting(&self, source: &ResourceRef) -> Option<ResolvedSource> {
        if !self.state.conference_available() {
            return None;
        }
        let service = MeetingService::new(
            self.state.pool().clone(),
            Arc::clone(self.state.perm()),
            Some(Arc::new(NoopMediaPlane::new(None))),
            "",
        );
        let caller = MeetingCaller {
            user_id: self.caller.user_id,
            org_id: self.caller.org_id,
            role: self.caller.role,
            request_id: self.caller.request_id.clone(),
        };
        let id = Uuid::parse_str(&source.resource_id).ok()?;
        let detail = service.get_meeting(&caller, id).await.ok()?;
        // Uses the same participant rule as session reads.
        let allowed: bool = sqlx::query_scalar(
            "SELECT EXISTS (
                 SELECT 1
                 FROM org_members om
                 JOIN users u ON u.id = om.user_id
                 WHERE om.org_id = $1
                   AND om.user_id = $2
                   AND om.deactivated_at IS NULL
                   AND u.status = 'active'
             ) AND NOT EXISTS (
                 SELECT 1
                 FROM meeting_participants mp
                 WHERE mp.meeting_id = $3
                   AND mp.participant_org_id = $1
                   AND mp.user_id = $2
                   AND mp.admission_state = 'rejected'
             )",
        )
        .bind(self.caller.org_id)
        .bind(self.caller.user_id)
        .bind(id)
        .fetch_one(self.state.pool())
        .await
        .ok()?;
        if !allowed {
            return None;
        }
        Some(ResolvedSource {
            title: detail.meeting.title,
        })
    }

    async fn resolve_calendar(&self, source: &ResourceRef) -> Option<ResolvedSource> {
        let id = Uuid::parse_str(&source.resource_id).ok()?;
        let event = EventService::new(self.state.pool().clone())
            .get(self.caller, id)
            .await
            .ok()?;
        Some(ResolvedSource { title: event.title })
    }
}

fn chat_title(conversation: &achilles_message::Conversation) -> String {
    if let Some(name) = conversation.name.as_ref().filter(|name| !name.is_empty()) {
        return name.clone();
    }
    if let Some(peer) = &conversation.peer {
        return peer.display_name.clone();
    }
    "Conversation".to_owned()
}
