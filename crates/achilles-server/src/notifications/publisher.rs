//! Live notification publisher backed by [`achilles_realtime::gateway::Gateway`].

use std::sync::Arc;

use achilles_notify::{NotificationEvent, NotificationPublisher};
use achilles_realtime::gateway::Gateway;
use achilles_realtime::protocol::Event;
use uuid::Uuid;

/// [`NotificationPublisher`] implementation backed by [`Gateway::publish_to_user`].
pub(crate) struct GatewayNotificationPublisher {
    gateway: Arc<Gateway>,
}

impl GatewayNotificationPublisher {
    pub(crate) fn new(gateway: Arc<Gateway>) -> Self {
        Self { gateway }
    }
}

impl NotificationPublisher for GatewayNotificationPublisher {
    fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: NotificationEvent) {
        self.gateway.publish_to_user(
            org_id,
            user_id,
            Event {
                id: event.id,
                event_type: event.event_type,
                occurred_at: event.occurred_at,
                tenant_id: event.tenant_id,
                data: event.data,
            },
        );
    }
}
