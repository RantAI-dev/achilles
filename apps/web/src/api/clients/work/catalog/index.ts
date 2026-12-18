import { randomUuid } from '../../../../lib/randomUuid';
import type { Transport } from '../../../http';
import type { components } from '../../../schema.gen';

type S = components['schemas'];

export type ProductArea = S['ProductArea'];
export type ProductAreaPage = S['Page_ProductArea'];
export type NewProductArea = S['NewProductArea'];
export type UpdateProductArea = S['UpdateProductArea'];
export type MergeProductArea = S['MergeProductArea'];

export type FeatureDetail = S['FeatureDetail'];
export type FeatureSummary = S['FeatureSummary'];
export type FeaturePage = S['Page_FeatureSummary'];
export type NewFeature = S['NewFeature'];
export type UpdateFeature = S['UpdateFeature'];
export type FeatureDocument = S['FeatureDocument'];
export type FeatureDocumentPage = S['Page_FeatureDocument'];
export type NewFeatureDocument = S['NewFeatureDocument'];
export type FeatureDecision = S['FeatureDecision'];
export type FeatureDecisionPage = S['Page_FeatureDecision'];
export type NewFeatureDecision = S['NewFeatureDecision'];

export type Opportunity = S['Opportunity'];
export type OpportunityPage = S['Page_Opportunity'];
export type NewOpportunity = S['NewOpportunity'];
export type UpdateOpportunity = S['UpdateOpportunity'];
export type OpportunityEvidence = S['OpportunityEvidence'];
export type OpportunityEvidencePage = S['Page_OpportunityEvidence'];
export type NewOpportunityEvidence = S['NewOpportunityEvidence'];

export type ReleaseDetail = S['ReleaseDetail'];
export type ReleaseDetailPage = S['Page_ReleaseDetail'];
export type NewRelease = S['NewRelease'];
export type UpdateRelease = S['UpdateRelease'];
export type ReviewReleaseRequest = S['ReviewReleaseRequest'];
export type ConfirmReleaseRequest = S['ConfirmReleaseRequest'];
export type ReleaseReview = S['ReleaseReview'];

export type GoalDetail = S['GoalDetail'];
export type GoalPage = S['Page_GoalDetail'];
export type NewGoal = S['NewGoal'];
export type UpdateGoal = S['UpdateGoal'];
export type NewKeyResultInput = S['NewKeyResultInput'];
export type InitiativeDetail = S['InitiativeDetail'];
export type InitiativePage = S['Page_InitiativeDetail'];
export type NewInitiative = S['NewInitiative'];

export type MetricDetail = S['MetricDetail'];
export type MetricPage = S['Page_MetricDetail'];
export type NewMetric = S['NewMetric'];
export type MetricObservation = S['MetricObservation'];
export type MetricObservationPage = S['Page_MetricObservation'];
export type NewObservation = S['NewObservation'];
export type ObservationFollowup = S['ObservationFollowup'];
export type NewObservationFollowup = S['NewObservationFollowup'];

export interface PageParams {
  limit?: number;
  cursor?: string;
}

export interface ListAreasQuery extends PageParams {
  includeArchived?: boolean;
}

export interface ListFeaturesQuery extends PageParams {
  q?: string;
  areaId?: string;
  stage?: string;
  includeRetired?: boolean;
}

export interface ListOpportunitiesQuery extends PageParams {
  stage?: string;
  horizon?: string;
  featureId?: string;
  includeArchived?: boolean;
}

export interface ListReleasesQuery extends PageParams {
  status?: string;
}

export interface ListMetricsQuery extends PageParams {
  featureId?: string;
  projectId?: string;
  keyResultId?: string;
}

/** Options for idempotent catalog creates and actions: supply a stable key when retrying the same body. */
export interface MutationOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

const enc = encodeURIComponent;

function queryString(params: object): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
    if (value === null || value === undefined) continue;
    parts.push(`${enc(key)}=${enc(String(value))}`);
  }
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

function post<T>(
  transport: Transport,
  path: string,
  body: unknown,
  options: MutationOptions = {},
): Promise<T> {
  return transport.request<T>({
    method: 'POST',
    path,
    headers: { 'Idempotency-Key': options.idempotencyKey ?? randomUuid() },
    body,
    signal: options.signal,
  });
}

/**
 * Typed client for the Work catalog, discovery, release and outcome `/v1` routes. Every method goes
 * through `Transport.request`; mutation POSTs always carry an `Idempotency-Key` (fresh unless given).
 */
export function createWorkCatalogClient(transport: Transport) {
  const get = <T>(path: string, signal?: AbortSignal): Promise<T> =>
    transport.request<T>({ method: 'GET', path, signal });
  const patch = <T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> =>
    transport.request<T>({ method: 'PATCH', path, body, signal });
  const del = (path: string, signal?: AbortSignal): Promise<void> =>
    transport.request<void>({ method: 'DELETE', path, signal });
  const postRequest = <T>(path: string, body: unknown, options?: MutationOptions): Promise<T> =>
    post<T>(transport, path, body, options);

  return {
    listAreas(productId: string, query: ListAreasQuery = {}, signal?: AbortSignal): Promise<ProductAreaPage> {
      return get<ProductAreaPage>(`/v1/products/${enc(productId)}/areas${queryString(query)}`, signal);
    },
    createArea(productId: string, body: NewProductArea, options?: MutationOptions): Promise<ProductArea> {
      return postRequest<ProductArea>(`/v1/products/${enc(productId)}/areas`, body, options);
    },
    updateArea(areaId: string, body: UpdateProductArea, signal?: AbortSignal): Promise<ProductArea> {
      return patch<ProductArea>(`/v1/product-areas/${enc(areaId)}`, body, signal);
    },
    deleteArea(areaId: string, expectedVersion: number, signal?: AbortSignal): Promise<void> {
      return del(`/v1/product-areas/${enc(areaId)}?expectedVersion=${enc(String(expectedVersion))}`, signal);
    },
    mergeArea(areaId: string, body: MergeProductArea, options?: MutationOptions): Promise<ProductArea> {
      return postRequest<ProductArea>(`/v1/product-areas/${enc(areaId)}/merge`, body, options);
    },

    listFeatures(productId: string, query: ListFeaturesQuery = {}, signal?: AbortSignal): Promise<FeaturePage> {
      return get<FeaturePage>(`/v1/products/${enc(productId)}/features${queryString(query)}`, signal);
    },
    createFeature(productId: string, body: NewFeature, options?: MutationOptions): Promise<FeatureDetail> {
      return postRequest<FeatureDetail>(`/v1/products/${enc(productId)}/features`, body, options);
    },
    getFeature(featureId: string, signal?: AbortSignal): Promise<FeatureDetail> {
      return get<FeatureDetail>(`/v1/features/${enc(featureId)}`, signal);
    },
    updateFeature(featureId: string, body: UpdateFeature, signal?: AbortSignal): Promise<FeatureDetail> {
      return patch<FeatureDetail>(`/v1/features/${enc(featureId)}`, body, signal);
    },
    listFeatureDocuments(
      featureId: string,
      page: PageParams = {},
      signal?: AbortSignal,
    ): Promise<FeatureDocumentPage> {
      return get<FeatureDocumentPage>(
        `/v1/features/${enc(featureId)}/documents${queryString(page)}`,
        signal,
      );
    },
    addFeatureDocument(
      featureId: string,
      body: NewFeatureDocument,
      options?: MutationOptions,
    ): Promise<FeatureDocument> {
      return postRequest<FeatureDocument>(`/v1/features/${enc(featureId)}/documents`, body, options);
    },
    listFeatureDecisions(
      featureId: string,
      page: PageParams = {},
      signal?: AbortSignal,
    ): Promise<FeatureDecisionPage> {
      return get<FeatureDecisionPage>(
        `/v1/features/${enc(featureId)}/decisions${queryString(page)}`,
        signal,
      );
    },
    addFeatureDecision(
      featureId: string,
      body: NewFeatureDecision,
      options?: MutationOptions,
    ): Promise<FeatureDecision> {
      return postRequest<FeatureDecision>(`/v1/features/${enc(featureId)}/decisions`, body, options);
    },

    listOpportunities(
      productId: string,
      query: ListOpportunitiesQuery = {},
      signal?: AbortSignal,
    ): Promise<OpportunityPage> {
      return get<OpportunityPage>(
        `/v1/products/${enc(productId)}/opportunities${queryString(query)}`,
        signal,
      );
    },
    createOpportunity(
      productId: string,
      body: NewOpportunity,
      options?: MutationOptions,
    ): Promise<Opportunity> {
      return postRequest<Opportunity>(
        `/v1/products/${enc(productId)}/opportunities`,
        body,
        options,
      );
    },
    getOpportunity(opportunityId: string, signal?: AbortSignal): Promise<Opportunity> {
      return get<Opportunity>(`/v1/opportunities/${enc(opportunityId)}`, signal);
    },
    updateOpportunity(
      opportunityId: string,
      body: UpdateOpportunity,
      signal?: AbortSignal,
    ): Promise<Opportunity> {
      return patch<Opportunity>(`/v1/opportunities/${enc(opportunityId)}`, body, signal);
    },
    listOpportunityEvidence(
      opportunityId: string,
      page: PageParams = {},
      signal?: AbortSignal,
    ): Promise<OpportunityEvidencePage> {
      return get<OpportunityEvidencePage>(
        `/v1/opportunities/${enc(opportunityId)}/evidence${queryString(page)}`,
        signal,
      );
    },
    addOpportunityEvidence(
      opportunityId: string,
      body: NewOpportunityEvidence,
      options?: MutationOptions,
    ): Promise<OpportunityEvidence> {
      return postRequest<OpportunityEvidence>(
        `/v1/opportunities/${enc(opportunityId)}/evidence`,
        body,
        options,
      );
    },

    listReleases(
      productId: string,
      query: ListReleasesQuery = {},
      signal?: AbortSignal,
    ): Promise<ReleaseDetailPage> {
      return get<ReleaseDetailPage>(
        `/v1/products/${enc(productId)}/releases${queryString(query)}`,
        signal,
      );
    },
    createRelease(
      productId: string,
      body: NewRelease,
      options?: MutationOptions,
    ): Promise<ReleaseDetail> {
      return postRequest<ReleaseDetail>(`/v1/products/${enc(productId)}/releases`, body, options);
    },
    getRelease(releaseId: string, signal?: AbortSignal): Promise<ReleaseDetail> {
      return get<ReleaseDetail>(`/v1/releases/${enc(releaseId)}`, signal);
    },
    updateRelease(releaseId: string, body: UpdateRelease, signal?: AbortSignal): Promise<ReleaseDetail> {
      return patch<ReleaseDetail>(`/v1/releases/${enc(releaseId)}`, body, signal);
    },
    reviewRelease(
      releaseId: string,
      body: ReviewReleaseRequest,
      options?: MutationOptions,
    ): Promise<ReleaseReview> {
      return postRequest<ReleaseReview>(`/v1/releases/${enc(releaseId)}/review`, body, options);
    },
    confirmRelease(
      releaseId: string,
      body: ConfirmReleaseRequest,
      options?: MutationOptions,
    ): Promise<ReleaseDetail> {
      return postRequest<ReleaseDetail>(`/v1/releases/${enc(releaseId)}/confirm`, body, options);
    },

    listGoals(page: PageParams = {}, signal?: AbortSignal): Promise<GoalPage> {
      return get<GoalPage>(`/v1/goals${queryString(page)}`, signal);
    },
    createGoal(body: NewGoal, options?: MutationOptions): Promise<GoalDetail> {
      return postRequest<GoalDetail>('/v1/goals', body, options);
    },
    getGoal(goalId: string, signal?: AbortSignal): Promise<GoalDetail> {
      return get<GoalDetail>(`/v1/goals/${enc(goalId)}`, signal);
    },
    updateGoal(goalId: string, body: UpdateGoal, signal?: AbortSignal): Promise<GoalDetail> {
      return patch<GoalDetail>(`/v1/goals/${enc(goalId)}`, body, signal);
    },

    listInitiatives(page: PageParams = {}, signal?: AbortSignal): Promise<InitiativePage> {
      return get<InitiativePage>(`/v1/initiatives${queryString(page)}`, signal);
    },
    createInitiative(body: NewInitiative, options?: MutationOptions): Promise<InitiativeDetail> {
      return postRequest<InitiativeDetail>('/v1/initiatives', body, options);
    },
    getInitiative(initiativeId: string, signal?: AbortSignal): Promise<InitiativeDetail> {
      return get<InitiativeDetail>(`/v1/initiatives/${enc(initiativeId)}`, signal);
    },

    listMetrics(query: ListMetricsQuery = {}, signal?: AbortSignal): Promise<MetricPage> {
      return get<MetricPage>(`/v1/metrics${queryString(query)}`, signal);
    },
    createMetric(body: NewMetric, options?: MutationOptions): Promise<MetricDetail> {
      return postRequest<MetricDetail>('/v1/metrics', body, options);
    },
    getMetric(metricId: string, signal?: AbortSignal): Promise<MetricDetail> {
      return get<MetricDetail>(`/v1/metrics/${enc(metricId)}`, signal);
    },
    listMetricObservations(
      metricId: string,
      page: PageParams = {},
      signal?: AbortSignal,
    ): Promise<MetricObservationPage> {
      return get<MetricObservationPage>(
        `/v1/metrics/${enc(metricId)}/observations${queryString(page)}`,
        signal,
      );
    },
    recordMetricObservation(
      metricId: string,
      body: NewObservation,
      options?: MutationOptions,
    ): Promise<MetricObservation> {
      return postRequest<MetricObservation>(
        `/v1/metrics/${enc(metricId)}/observations`,
        body,
        options,
      );
    },
    createObservationFollowup(
      observationId: string,
      body: NewObservationFollowup,
      options?: MutationOptions,
    ): Promise<ObservationFollowup> {
      return postRequest<ObservationFollowup>(
        `/v1/observations/${enc(observationId)}/follow-ups`,
        body,
        options,
      );
    },
  };
}

export type WorkCatalogClient = ReturnType<typeof createWorkCatalogClient>;
