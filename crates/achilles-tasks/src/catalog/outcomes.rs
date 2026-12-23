//! Outcome facade re-exporting goals, initiatives, metrics, observations, and follow-ups.
pub use super::followups::{NewObservationFollowup, ObservationFollowup, create_followup};
pub use super::goals::{
    GoalDetail, InitiativeDetail, KeyResultDetail, NewGoal, NewInitiative, NewKeyResultInput,
    UpdateGoal, create_goal, create_initiative, get_goal, get_initiative, list_goals,
    list_initiatives, update_goal,
};
pub use super::metrics::{
    ListMetricsQuery, MetricDetail, MetricObservation, NewMetric, NewObservation, create_metric,
    get_metric, list_metrics, list_observations, record_observation,
};
