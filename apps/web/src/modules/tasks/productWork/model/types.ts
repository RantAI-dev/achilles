import type { TaskItem, TaskProject, UserProfile } from '../../../../types/achilles';
import type { ContextKey, WorkTeams } from '../../workTeams/contract';

export type ProductKey = `product:${string}`;

export type FeatureStage = 'Planned' | 'Beta' | 'Live' | 'Deprecated' | 'Retired';
export type Priority = 'Low' | 'Medium' | 'High' | 'Urgent';
export type OpportunityStage = 'Now' | 'Next' | 'Later' | 'Deferred' | 'Archived';
export type ReleaseStatus = 'Planned' | 'Released';

export interface ProductMeta {
  vision: string;
  audience: string;
  goal: string;
  initiative: string;
  metricName: string;
  base: number;
  target: number;
  unit: string;
  reviewDate: string;
  ownerId: string;
}

export interface Area {
  id: string;
  name: string;
}

export interface FeatureDocument {
  id: string;
  title: string;
  reference: string;
  revision?: string;
  addedBy: string;
  addedAt: string;
}

export interface Decision {
  id: string;
  title: string;
  reason: string;
  actorId: string;
  at: string;
  supersedesId?: string;
}

export interface AuditEntry {
  id: string;
  at: string;
  actorId: string;
  text: string;
}

export interface Feature {
  id: string;
  productKey: ProductKey;
  areaId: string;
  parentId?: string;
  name: string;
  summary: string;
  ownerId: string;
  stage: FeatureStage;
  dependsOn: string[];
  effectiveDate?: string;
  replacementId?: string;
  migrationNote?: string;
  documents: FeatureDocument[];
  decisions: Decision[];
  audit: AuditEntry[];
}

export interface Evidence {
  id: string;
  sourceKind: string;
  sourceId: string;
  quote: string;
  sender: string;
  recordedAt: string;
}

export interface Opportunity {
  id: string;
  productKey: ProductKey;
  title: string;
  problem: string;
  source: string;
  ownerId: string;
  priority: Priority;
  stage: OpportunityStage;
  rank: number;
  targetDate?: string;
  stageReason: string;
  featureIds: string[];
  itemIds: string[];
  projectIds: string[];
  evidence: Evidence[];
  createdAt: string;
  resolvedReleaseId?: string;
}

export interface ReleaseItemSnapshot {
  id: string;
  title: string;
  projectId?: string;
  projectName?: string;
  version: number;
  featureIds: string[];
  featureNames: string[];
}

export interface ReleaseSnapshot {
  name: string;
  notes: string;
  leadId: string;
  plannedDate: string;
  releasedAt: string;
  confirmedBy: string;
  itemIds: string[];
  items: ReleaseItemSnapshot[];
  features: { id: string; name: string }[];
  feedback: { id: string; title: string }[];
  decisions: string[];
}

export interface ReleaseCorrection {
  id: string;
  note: string;
  actorId: string;
  at: string;
}

export interface Release {
  id: string;
  productKey: ProductKey;
  name: string;
  ownerId: string;
  plannedDate: string;
  notes: string;
  status: ReleaseStatus;
  itemIds: string[];
  version: number;
  reviewToken?: string;
  createdAt: string;
  createdBy: string;
  releasedAt?: string;
  snapshot?: ReleaseSnapshot;
  corrections: ReleaseCorrection[];
  history: AuditEntry[];
}

export type MetricDirection = 'increase' | 'decrease';

export interface Observation {
  id: string;
  value: number;
  period: string;
  source: string;
  recordedBy: string;
  recordedAt: string;
  learning: string;
  supersedesId?: string;
}

export interface Metric {
  id: string;
  productKey: ProductKey;
  name: string;
  unit: string;
  direction: MetricDirection;
  baseline: number;
  target: number;
  featureId?: string;
  projectId?: string;
  releaseId?: string;
  ownerId: string;
  reviewDate: string;
  sourceKind: 'manual' | 'base';
  observations: Observation[];
}

export interface ProjectScope {
  mode: 'all' | 'selected';
  itemIds: string[];
}

export interface FollowUpRef {
  kind: 'opportunity' | 'task';
  id: string;
}

export interface ProductWorkspaceState {
  productKey: ProductKey;
  meta: ProductMeta;
  areas: Area[];
  features: Feature[];
  /** Task IDs with an explicit direct link to this product. */
  directTaskIds: string[];
  /** Task ID -> feature IDs belonging to this product. */
  featureLinks: Record<string, string[]>;
  /** Project ID -> all/selected contribution scope for this product. */
  projectScopes: Record<string, ProjectScope>;
  opportunities: Opportunity[];
  releases: Release[];
  metrics: Metric[];
  itemVersions: Record<string, number>;
  followUps: Record<string, FollowUpRef>;
}

export interface SchemaSeed {
  revision: number;
}

export interface MembershipReasons {
  direct: boolean;
  featureIds: string[];
  projectIds: string[];
}

export interface ReleaseBlocker {
  itemId: string;
  title: string;
  reason: string;
  visible: boolean;
}

export interface ReleaseReview {
  blockers: ReleaseBlocker[];
  token: string;
  visibleItems: TaskItem[];
  featureIds: string[];
}

export interface ProductContextScope {
  viewerId: string;
  context: { key: ProductKey; name: string; canManage: boolean; archived: boolean };
  users: UserProfile[];
  items: TaskItem[];
  projects: TaskProject[];
}

export interface WorkspaceScope {
  viewerId: string;
  teams: WorkTeams;
  items: TaskItem[];
  projects: TaskProject[];
  users: UserProfile[];
}

export interface CatalogFilter {
  query: string;
  areaId: string;
  stage: FeatureStage | 'All';
  showRetired: boolean;
}

export const PRODUCT_KEY_PREFIX = 'product:';
export const PROJECT_KEY_PREFIX = 'project:';

export function isProductKey(key: string): key is ProductKey {
  return key.startsWith(PRODUCT_KEY_PREFIX);
}

export function asProductKey(value: string): ProductKey {
  return isProductKey(value) ? value : `${PRODUCT_KEY_PREFIX}${value}`;
}

export function productIdOf(key: ContextKey | string): string {
  return key.startsWith(PRODUCT_KEY_PREFIX) ? key.slice(PRODUCT_KEY_PREFIX.length) : key;
}

export function projectIdOf(key: string): string {
  return key.startsWith(PROJECT_KEY_PREFIX) ? key.slice(PROJECT_KEY_PREFIX.length) : key;
}

export function projectKeyOf(projectId: string): `project:${string}` {
  return `${PROJECT_KEY_PREFIX}${projectIdOf(projectId)}`;
}

export const FEATURE_STAGES: FeatureStage[] = ['Planned', 'Beta', 'Live', 'Deprecated', 'Retired'];
export const OPPORTUNITY_STAGES: OpportunityStage[] = ['Now', 'Next', 'Later', 'Deferred', 'Archived'];
export const PRIORITIES: Priority[] = ['Low', 'Medium', 'High', 'Urgent'];
