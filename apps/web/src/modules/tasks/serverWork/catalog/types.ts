import type { components } from '../../../../api/schema.gen';

type Schemas = components['schemas'];

export type ProductArea = Schemas['ProductArea'];
export type ProductAreaPage = Schemas['Page_ProductArea'];
export type NewProductArea = Schemas['NewProductArea'];
export type UpdateProductArea = Schemas['UpdateProductArea'];
export type MergeProductArea = Schemas['MergeProductArea'];

export type FeatureSummary = Schemas['FeatureSummary'];
export type FeatureSummaryPage = Schemas['Page_FeatureSummary'];
export type FeatureDetail = Schemas['FeatureDetail'];
export type NewFeature = Schemas['NewFeature'];
export type UpdateFeature = Schemas['UpdateFeature'];
export type FeatureDocument = Schemas['FeatureDocument'];
export type FeatureDocumentPage = Schemas['Page_FeatureDocument'];
export type NewFeatureDocument = Schemas['NewFeatureDocument'];
export type FeatureDecision = Schemas['FeatureDecision'];
export type FeatureDecisionPage = Schemas['Page_FeatureDecision'];
export type NewFeatureDecision = Schemas['NewFeatureDecision'];

export type Opportunity = Schemas['Opportunity'];
export type OpportunityPage = Schemas['Page_Opportunity'];
export type NewOpportunity = Schemas['NewOpportunity'];
export type UpdateOpportunity = Schemas['UpdateOpportunity'];
export type OpportunityEvidence = Schemas['OpportunityEvidence'];
export type OpportunityEvidencePage = Schemas['Page_OpportunityEvidence'];
export type NewOpportunityEvidence = Schemas['NewOpportunityEvidence'];

export type ReleaseDetail = Schemas['ReleaseDetail'];
export type ReleaseDetailPage = Schemas['Page_ReleaseDetail'];
export type NewRelease = Schemas['NewRelease'];
export type UpdateRelease = Schemas['UpdateRelease'];
export type ReviewReleaseRequest = Schemas['ReviewReleaseRequest'];
export type ConfirmReleaseRequest = Schemas['ConfirmReleaseRequest'];
export type ReleaseReview = Schemas['ReleaseReview'];
export type ReleaseBlocker = Schemas['ReleaseBlocker'];
export type ReleaseSnapshot = Schemas['ReleaseSnapshot'];

export type GoalDetail = Schemas['GoalDetail'];
export type GoalDetailPage = Schemas['Page_GoalDetail'];
export type NewGoal = Schemas['NewGoal'];
export type UpdateGoal = Schemas['UpdateGoal'];
export type KeyResultDetail = Schemas['KeyResultDetail'];
export type InitiativeDetail = Schemas['InitiativeDetail'];
export type InitiativeDetailPage = Schemas['Page_InitiativeDetail'];
export type NewInitiative = Schemas['NewInitiative'];
export type MetricDetail = Schemas['MetricDetail'];
export type MetricDetailPage = Schemas['Page_MetricDetail'];
export type NewMetric = Schemas['NewMetric'];
export type MetricObservation = Schemas['MetricObservation'];
export type MetricObservationPage = Schemas['Page_MetricObservation'];
export type NewObservation = Schemas['NewObservation'];
export type NewObservationFollowup = Schemas['NewObservationFollowup'];
export type ObservationFollowup = Schemas['ObservationFollowup'];

export interface PageQuery {
  limit?: number;
  cursor?: string | null;
}

export interface AreasQuery extends PageQuery {
  includeArchived?: boolean;
}

export interface FeaturesQuery extends PageQuery {
  q?: string;
  areaId?: string;
  stage?: string;
  includeRetired?: boolean;
}

export interface OpportunitiesQuery extends PageQuery {
  stage?: string;
  horizon?: string;
  featureId?: string;
  includeArchived?: boolean;
}

export interface ReleasesQuery extends PageQuery {
  status?: string;
}

export interface MetricsQuery extends PageQuery {
  featureId?: string;
  projectId?: string;
  keyResultId?: string;
}
