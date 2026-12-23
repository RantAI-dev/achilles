//! Registry metadata uses the same product visibility predicate for every attribution path.
use crate::access::PRODUCT_READ;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct WorkChoice {
    pub value: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct WorkFacets {
    pub products: Vec<WorkChoice>,
    pub features: Vec<WorkChoice>,
    pub sprints: Vec<WorkChoice>,
    pub description: String,
    #[schema(value_type = HashMap<String, Value>)]
    pub fields: Map<String, Value>,
    pub sources: Vec<String>,
}

// Keep origin identifiers out of the response. The HTTP layer resolves live source access
// after the Work read transaction releases its connection.
pub(super) fn projection() -> String {
    format!(
        "jsonb_build_object(
            'description', w.description,
            'sources', '[]'::jsonb,
            'fields', w.field_values,
            'products', (
                SELECT COALESCE(jsonb_agg(jsonb_build_object('value', p.id, 'label', p.name)
                                          ORDER BY p.id), '[]'::jsonb)
                FROM products p JOIN (
                    SELECT wp.product_id FROM work_products wp
                    WHERE wp.org_id = $1 AND wp.item_id = w.id
                    UNION
                    SELECT f.product_id FROM work_features wf
                    JOIN features f ON f.org_id = wf.org_id AND f.id = wf.feature_id
                    WHERE wf.org_id = $1 AND wf.item_id = w.id
                    UNION
                    SELECT pp.product_id FROM project_products pp
                    WHERE pp.org_id = $1 AND pp.project_id = w.project_id AND (
                        pp.mode = 'all' OR EXISTS (
                            SELECT 1 FROM project_product_items pi
                            WHERE pi.org_id = $1 AND pi.project_id = pp.project_id
                              AND pi.product_id = pp.product_id AND pi.item_id = w.id
                        )
                    )
                ) links ON links.product_id = p.id
                WHERE p.org_id = $1 AND {PRODUCT_READ}
            ),
            'features', (
                SELECT COALESCE(jsonb_agg(jsonb_build_object('value', f.id, 'label', f.name)
                                          ORDER BY f.id), '[]'::jsonb)
                FROM work_features wf
                JOIN features f ON f.org_id = wf.org_id AND f.id = wf.feature_id
                JOIN products p ON p.org_id = f.org_id AND p.id = f.product_id
                WHERE wf.org_id = $1 AND wf.item_id = w.id AND {PRODUCT_READ}
            ),
            'sprints', (
                SELECT COALESCE(jsonb_agg(jsonb_build_object('value', s.id, 'label', s.name)
                                          ORDER BY s.id), '[]'::jsonb)
                FROM work_sprint_items si
                JOIN work_sprints s ON s.org_id = si.org_id AND s.id = si.sprint_id
                WHERE si.org_id = $1 AND si.item_id = w.id AND s.project_id = w.project_id
            )
        ) AS facets,
        (SELECT jsonb_build_object(
            'sourceModule', l.source_module, 'resourceType', l.resource_type,
            'resourceId', l.resource_id, 'partType', l.part_type, 'partId', l.part_id,
            'revisionId', l.revision_id
         ) FROM work_resource_links l WHERE l.org_id = $1 AND l.item_id = w.id
             AND l.removed_at IS NULL AND l.relation = 'origin') AS origin"
    )
}
