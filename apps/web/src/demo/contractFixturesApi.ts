/** What the contract suite asks of the demo door to set up people and read what they left behind. */
export interface ContractFixturesApi {
  createOrg(name?: string): Promise<string>;
  createUser(opts?: { orgId?: string; role?: string; status?: string }): Promise<{
    userId: string;
    orgId: string;
    email: string;
    password: string;
  }>;
  setMembership(
    orgId: string,
    userId: string,
    change: { deactivated?: boolean; managerId?: string | null }
  ): Promise<void>;
  /** Changes one asset's kind behind the API, as a row written before kinds were closed. */
  setAssetKind(assetId: string, kind: string): Promise<void>;
  addMembership(orgId: string, userId: string, role: string): Promise<void>;
  setAuthToken(userId: string, kind: 'invite' | 'password_reset', token: string): Promise<void>;
  addPendingOutgoingContact(orgId: string, userId: string, email: string): Promise<void>;
  auditActions(orgId: string): Promise<string[]>;
  auditRows(orgId: string): Promise<{ action: string; objectType: string; objectId: string | null }[]>;
  contactRowCount(userId: string): Promise<number>;
  setContactStatus(orgId: string, userId: string, contactUserId: string, status: 'accepted' | 'blocked'): Promise<void>;
  conversationArchive(conversationId: string): Promise<{ archivedAt: string | null; archivedBy: string | null }>;
  /** Runs the demo's scheduled jobs of one kind (scheduledJobs.ts); an unknown kind reports zeros. */
  advanceScheduledJobs(body: { orgId: string; advanceSeconds?: number; kind?: string }): Promise<{
    processed: number;
    succeeded: number;
    failed: number;
    retried: number;
  }>;
  conversationDissolve(conversationId: string): Promise<{ dissolvedAt: string | null; dissolvedBy: string | null }>;
}
