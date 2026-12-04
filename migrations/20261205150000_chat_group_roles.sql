-- W2-9: group roles. Every roster row carries a role; a channel has at most one owner. dm and ext_dm
-- rows stay 'member' because direct conversations have no roles. Guests and members of another org
-- are never owner or admin; the service enforces that, because the rule spans org_members.

ALTER TABLE conversation_members
    ADD COLUMN role text NOT NULL DEFAULT 'member',
    ADD CONSTRAINT ck_conversation_members_role CHECK (role IN ('owner', 'admin', 'member'));

CREATE UNIQUE INDEX uq_conversation_members_conversation_id_owner
    ON conversation_members (conversation_id) WHERE role = 'owner';

-- backfill:start
-- The owner of each existing channel is its creator while the creator is still an eligible member,
-- otherwise the eligible member who joined first. Eligible means active, of the channel's own org,
-- and not a guest. A channel with no eligible member stays without an owner.
WITH eligible AS (
    SELECT cm.id,
           cm.conversation_id,
           row_number() OVER (
               PARTITION BY cm.conversation_id
               ORDER BY (cm.user_id = c.created_by) DESC, cm.created_at ASC, cm.id ASC
           ) AS rank
    FROM conversation_members cm
    JOIN conversations c ON c.id = cm.conversation_id
    JOIN org_members om ON om.org_id = cm.org_id AND om.user_id = cm.user_id
    JOIN users u ON u.id = cm.user_id
    WHERE c.kind = 'channel'
      AND cm.org_id = c.org_id
      AND om.role <> 'guest'
      AND om.deactivated_at IS NULL
      AND u.status = 'active'
      AND NOT EXISTS (
          SELECT 1 FROM conversation_members o
          WHERE o.conversation_id = cm.conversation_id AND o.role = 'owner'
      )
)
UPDATE conversation_members cm
SET role = 'owner', updated_at = now()
FROM eligible e
WHERE cm.id = e.id AND e.rank = 1;
-- backfill:end
