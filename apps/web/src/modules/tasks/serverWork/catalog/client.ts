import type { Transport } from '../../../../api/http';
import { randomUuid } from '../../../../lib/randomUuid';
import type {
  AreasQuery,
  ConfirmReleaseRequest,
  FeatureDecision,
  FeatureDecisionPage,
  FeatureDetail,
  FeatureDocument,
  FeatureDocumentPage,
  FeatureSummaryPage,
  FeaturesQuery,
  GoalDetail,
  GoalDetailPage,
  InitiativeDetail,
  InitiativeDetailPage,
  MergeProductArea,
  MetricDetail,
  MetricDetailPage,
  MetricObservation,
  MetricObservationPage,
  MetricsQuery,
  NewFeature,
  NewFeatureDecision,
  NewFeatureDocument,
  NewGoal,
  NewInitiative,
  NewMetric,
  NewObservation,
  NewObservationFollowup,
  NewOpportunity,
  NewOpportunityEvidence,
  NewProductArea,
  NewRelease,
  ObservationFollowup,
  Opportunity,
  OpportunityEvidence,
  OpportunityEvidencePage,
  OpportunityPage,
  OpportunitiesQuery,
  PageQuery,
  ProductArea,
  ProductAreaPage,
  ReleaseDetail,
  ReleaseDetailPage,
  ReleaseReview,
  ReleasesQuery,
  ReviewReleaseRequest,
  UpdateFeature,
  UpdateGoal,
  UpdateOpportunity,
  UpdateProductArea,
  UpdateRelease,
} from './types';
export * from './types';

const enc = encodeURIComponent;

function queryString(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    search.set(key, String(value));
  }
  const raw = search.toString();
  return raw ? `?${raw}` : '';
}

function writeHeaders(idempotencyKey?: string): Record<string, string> | undefined {
  const key = idempotencyKey && idempotencyKey.trim() ? idempotencyKey : randomUuid();
  return { 'Idempotency-Key': key };
}

/**
 * Typed transport wrappers for the Work catalog, discovery, release, and outcome endpoints.
 * Kept under this module until the shared work catalog client lands in `api/clients/work`.
 */
export function createWorkCatalogClient(transport: Transport) {
  const productPath = (productId: string) => `/v1/products/${enc(productId)}`;
  const featurePath = (featureId: string) => `/v1/features/${enc(featureId)}`;
  const opportunityPath = (opportunityId: string) => `/v1/opportunities/${enc(opportunityId)}`;
  const releasePath = (releaseId: string) => `/v1/releases/${enc(releaseId)}`;
  const metricPath = (metricId: string) => `/v1/metrics/${enc(metricId)}`;

  return {
    listAreas(productId: string, query: AreasQuery = {}, signal?: AbortSignal): Promise<ProductAreaPage> {
      const search = queryString({
        includeArchived: query.includeArchived,
        limit: query.limit,
        cursor: query.cursor ?? undefined,
      });
      return transport.request<ProductAreaPage>({
        method: 'GET',
        path: `${productPath(productId)}/areas${search}`,
        signal,
      });
    },

    createArea(
      productId: string,
      body: NewProductArea,
      idempotencyKey?: string,
      signal?: AbortSignal,
    ): Promise<ProductArea> {
      return transport.request<ProductArea>({
        method: 'POST',
        path: `${productPath(productId)}/areas`,
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },

    updateArea(
      areaId: string,
      body: UpdateProductArea,
      signal?: AbortSignal,
    ): Promise<ProductArea> {
      return transport.request<ProductArea>({
        method: 'PATCH',
        path: `/v1/product-areas/${enc(areaId)}`,
        body,
        signal,
      });
    },

    deleteArea(areaId: string, expectedVersion: number, signal?: AbortSignal): Promise<void> {
      return transport.request<void>({
        method: 'DELETE',
        path: `/v1/product-areas/${enc(areaId)}${queryString({ expectedVersion })}`,
        signal,
      });
    },

    mergeArea(
      areaId: string,
      body: MergeProductArea,
      idempotencyKey?: string,
      signal?: AbortSignal,
    ): Promise<ProductArea> {
      return transport.request<ProductArea>({
        method: 'POST',
        path: `/v1/product-areas/${enc(areaId)}/merge`,
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },

    listFeatures(
      productId: string,
      query: FeaturesQuery = {},
      signal?: AbortSignal,
    ): Promise<FeatureSummaryPage> {
      const search = queryString({
        q: query.q,
        areaId: query.areaId,
        stage: query.stage,
        includeRetired: query.includeRetired,
        limit: query.limit,
        cursor: query.cursor ?? undefined,
      });
      return transport.request<FeatureSummaryPage>({
        method: 'GET',
        path: `${productPath(productId)}/features${search}`,
        signal,
      });
    },

    getFeature(featureId: string, signal?: AbortSignal): Promise<FeatureDetail> {
      return transport.request<FeatureDetail>({
        method: 'GET',
        path: featurePath(featureId),
        signal,
      });
    },

    createFeature(
      productId: string,
      body: NewFeature,
      idempotencyKey?: string,
      signal?: AbortSignal,
    ): Promise<FeatureDetail> {
      return transport.request<FeatureDetail>({
        method: 'POST',
        path: `${productPath(productId)}/features`,
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },

    updateFeature(
      featureId: string,
      body: UpdateFeature,
      signal?: AbortSignal,
    ): Promise<FeatureDetail> {
      return transport.request<FeatureDetail>({
        method: 'PATCH',
        path: featurePath(featureId),
        body,
        signal,
      });
    },

    listFeatureDocuments(
      featureId: string,
      query: PageQuery = {},
      signal?: AbortSignal,
    ): Promise<FeatureDocumentPage> {
      const search = queryString({ limit: query.limit, cursor: query.cursor ?? undefined });
      return transport.request<FeatureDocumentPage>({
        method: 'GET',
        path: `${featurePath(featureId)}/documents${search}`,
        signal,
      });
    },

    addFeatureDocument(
      featureId: string,
      body: NewFeatureDocument,
      idempotencyKey?: string,
      signal?: AbortSignal,
    ): Promise<FeatureDocument> {
      return transport.request<FeatureDocument>({
        method: 'POST',
        path: `${featurePath(featureId)}/documents`,
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },

    listFeatureDecisions(
      featureId: string,
      query: PageQuery = {},
      signal?: AbortSignal,
    ): Promise<FeatureDecisionPage> {
      const search = queryString({ limit: query.limit, cursor: query.cursor ?? undefined });
      return transport.request<FeatureDecisionPage>({
        method: 'GET',
        path: `${featurePath(featureId)}/decisions${search}`,
        signal,
      });
    },

    addFeatureDecision(
      featureId: string,
      body: NewFeatureDecision,
      idempotencyKey?: string,
      signal?: AbortSignal,
    ): Promise<FeatureDecision> {
      return transport.request<FeatureDecision>({
        method: 'POST',
        path: `${featurePath(featureId)}/decisions`,
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },

    listOpportunities(
      productId: string,
      query: OpportunitiesQuery = {},
      signal?: AbortSignal,
    ): Promise<OpportunityPage> {
      const search = queryString({
        stage: query.stage,
        horizon: query.horizon,
        featureId: query.featureId,
        includeArchived: query.includeArchived,
        limit: query.limit,
        cursor: query.cursor ?? undefined,
      });
      return transport.request<OpportunityPage>({
        method: 'GET',
        path: `${productPath(productId)}/opportunities${search}`,
        signal,
      });
    },

    createOpportunity(
      productId: string,
      body: NewOpportunity,
      idempotencyKey?: string,
      signal?: AbortSignal,
    ): Promise<Opportunity> {
      return transport.request<Opportunity>({
        method: 'POST',
        path: `${productPath(productId)}/opportunities`,
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },

    getOpportunity(opportunityId: string, signal?: AbortSignal): Promise<Opportunity> {
      return transport.request<Opportunity>({
        method: 'GET',
        path: opportunityPath(opportunityId),
        signal,
      });
    },

    updateOpportunity(
      opportunityId: string,
      body: UpdateOpportunity,
      signal?: AbortSignal,
    ): Promise<Opportunity> {
      return transport.request<Opportunity>({
        method: 'PATCH',
        path: opportunityPath(opportunityId),
        body,
        signal,
      });
    },

    listOpportunityEvidence(
      opportunityId: string,
      query: PageQuery = {},
      signal?: AbortSignal,
    ): Promise<OpportunityEvidencePage> {
      const search = queryString({ limit: query.limit, cursor: query.cursor ?? undefined });
      return transport.request<OpportunityEvidencePage>({
        method: 'GET',
        path: `${opportunityPath(opportunityId)}/evidence${search}`,
        signal,
      });
    },

    addOpportunityEvidence(
      opportunityId: string,
      body: NewOpportunityEvidence,
      idempotencyKey?: string,
      signal?: AbortSignal,
    ): Promise<OpportunityEvidence> {
      return transport.request<OpportunityEvidence>({
        method: 'POST',
        path: `${opportunityPath(opportunityId)}/evidence`,
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },

    listReleases(
      productId: string,
      query: ReleasesQuery = {},
      signal?: AbortSignal,
    ): Promise<ReleaseDetailPage> {
      const search = queryString({
        status: query.status,
        limit: query.limit,
        cursor: query.cursor ?? undefined,
      });
      return transport.request<ReleaseDetailPage>({
        method: 'GET',
        path: `${productPath(productId)}/releases${search}`,
        signal,
      });
    },

    createRelease(
      productId: string,
      body: NewRelease,
      idempotencyKey?: string,
      signal?: AbortSignal,
    ): Promise<ReleaseDetail> {
      return transport.request<ReleaseDetail>({
        method: 'POST',
        path: `${productPath(productId)}/releases`,
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },

    getRelease(releaseId: string, signal?: AbortSignal): Promise<ReleaseDetail> {
      return transport.request<ReleaseDetail>({
        method: 'GET',
        path: releasePath(releaseId),
        signal,
      });
    },

    updateRelease(
      releaseId: string,
      body: UpdateRelease,
      signal?: AbortSignal,
    ): Promise<ReleaseDetail> {
      return transport.request<ReleaseDetail>({
        method: 'PATCH',
        path: releasePath(releaseId),
        body,
        signal,
      });
    },

    reviewRelease(
      releaseId: string,
      body: ReviewReleaseRequest,
      idempotencyKey?: string,
      signal?: AbortSignal,
    ): Promise<ReleaseReview> {
      return transport.request<ReleaseReview>({
        method: 'POST',
        path: `${releasePath(releaseId)}/review`,
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },

    confirmRelease(
      releaseId: string,
      body: ConfirmReleaseRequest,
      idempotencyKey?: string,
      signal?: AbortSignal,
    ): Promise<ReleaseDetail> {
      return transport.request<ReleaseDetail>({
        method: 'POST',
        path: `${releasePath(releaseId)}/confirm`,
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },

    listGoals(query: PageQuery = {}, signal?: AbortSignal): Promise<GoalDetailPage> {
      const search = queryString({ limit: query.limit, cursor: query.cursor ?? undefined });
      return transport.request<GoalDetailPage>({ method: 'GET', path: `/v1/goals${search}`, signal });
    },

    createGoal(body: NewGoal, idempotencyKey?: string, signal?: AbortSignal): Promise<GoalDetail> {
      return transport.request<GoalDetail>({
        method: 'POST',
        path: '/v1/goals',
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },

    getGoal(goalId: string, signal?: AbortSignal): Promise<GoalDetail> {
      return transport.request<GoalDetail>({
        method: 'GET',
        path: `/v1/goals/${enc(goalId)}`,
        signal,
      });
    },

    updateGoal(goalId: string, body: UpdateGoal, signal?: AbortSignal): Promise<GoalDetail> {
      return transport.request<GoalDetail>({
        method: 'PATCH',
        path: `/v1/goals/${enc(goalId)}`,
        body,
        signal,
      });
    },

    listInitiatives(query: PageQuery = {}, signal?: AbortSignal): Promise<InitiativeDetailPage> {
      const search = queryString({ limit: query.limit, cursor: query.cursor ?? undefined });
      return transport.request<InitiativeDetailPage>({
        method: 'GET',
        path: `/v1/initiatives${search}`,
        signal,
      });
    },

    createInitiative(
      body: NewInitiative,
      idempotencyKey?: string,
      signal?: AbortSignal,
    ): Promise<InitiativeDetail> {
      return transport.request<InitiativeDetail>({
        method: 'POST',
        path: '/v1/initiatives',
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },

    getInitiative(initiativeId: string, signal?: AbortSignal): Promise<InitiativeDetail> {
      return transport.request<InitiativeDetail>({
        method: 'GET',
        path: `/v1/initiatives/${enc(initiativeId)}`,
        signal,
      });
    },

    listMetrics(query: MetricsQuery = {}, signal?: AbortSignal): Promise<MetricDetailPage> {
      const search = queryString({
        featureId: query.featureId,
        projectId: query.projectId,
        keyResultId: query.keyResultId,
        limit: query.limit,
        cursor: query.cursor ?? undefined,
      });
      return transport.request<MetricDetailPage>({
        method: 'GET',
        path: `/v1/metrics${search}`,
        signal,
      });
    },

    createMetric(body: NewMetric, idempotencyKey?: string, signal?: AbortSignal): Promise<MetricDetail> {
      return transport.request<MetricDetail>({
        method: 'POST',
        path: '/v1/metrics',
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },

    getMetric(metricId: string, signal?: AbortSignal): Promise<MetricDetail> {
      return transport.request<MetricDetail>({
        method: 'GET',
        path: metricPath(metricId),
        signal,
      });
    },

    listObservations(
      metricId: string,
      query: PageQuery = {},
      signal?: AbortSignal,
    ): Promise<MetricObservationPage> {
      const search = queryString({ limit: query.limit, cursor: query.cursor ?? undefined });
      return transport.request<MetricObservationPage>({
        method: 'GET',
        path: `${metricPath(metricId)}/observations${search}`,
        signal,
      });
    },

    recordObservation(
      metricId: string,
      body: NewObservation,
      idempotencyKey?: string,
      signal?: AbortSignal,
    ): Promise<MetricObservation> {
      return transport.request<MetricObservation>({
        method: 'POST',
        path: `${metricPath(metricId)}/observations`,
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },

    createFollowup(
      observationId: string,
      body: NewObservationFollowup,
      idempotencyKey?: string,
      signal?: AbortSignal,
    ): Promise<ObservationFollowup> {
      return transport.request<ObservationFollowup>({
        method: 'POST',
        path: `/v1/observations/${enc(observationId)}/follow-ups`,
        headers: writeHeaders(idempotencyKey),
        body,
        signal,
      });
    },
  };
}

export type WorkCatalogClient = ReturnType<typeof createWorkCatalogClient>;
