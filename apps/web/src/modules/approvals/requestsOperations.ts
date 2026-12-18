import { createApprovalOperations } from './requestsApprovalOperations';
import { createSubmitServiceOperation } from './requestsSubmitOperation';
import { createTriageOperation } from './requestsTriageOperation';
import type { RequestsHost, RequestsOperations } from './requestsTypes';

export type { RequestsOperations } from './requestsTypes';

export function createRequestsOperations(host: RequestsHost): RequestsOperations {
  const approval = createApprovalOperations(host);
  return {
    submitService: createSubmitServiceOperation(host),
    triage: createTriageOperation(host),
    ...approval,
  };
}
