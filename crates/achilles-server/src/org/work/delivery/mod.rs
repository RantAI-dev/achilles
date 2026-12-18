//! HTTP wiring and OpenAPI definitions for Work v7 Requests, controls, handovers, and sprints.
mod controls;
mod finance;
mod handovers;
mod requests;
mod sprints;

use super::OrgState;
use axum::Router;
use utoipa::OpenApi;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .merge(requests::router())
        .merge(controls::router())
        .merge(finance::router())
        .merge(handovers::router())
        .merge(sprints::router())
}

pub(super) fn openapi() -> utoipa::openapi::OpenApi {
    let mut doc = requests::RequestsDoc::openapi();
    doc.merge(controls::ControlsDoc::openapi());
    doc.merge(finance::FinanceDoc::openapi());
    doc.merge(handovers::HandoversDoc::openapi());
    doc.merge(sprints::SprintsDoc::openapi());
    doc
}
