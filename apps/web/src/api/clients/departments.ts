import type { Transport } from '../http';
import type { components } from '../schema.gen';
import { fetchAllPages } from './pages';

export type DepartmentResponse = components['schemas']['DepartmentResponse'];
export type CreateDepartmentRequest = components['schemas']['CreateDepartmentRequest'];
export type PatchDepartmentRequest = components['schemas']['PatchDepartmentRequest'];

export function listDepartments(t: Transport, signal?: AbortSignal): Promise<DepartmentResponse[]> {
  return fetchAllPages<DepartmentResponse>(t, '/v1/departments', 200, signal);
}

export function createDepartment(t: Transport, body: CreateDepartmentRequest): Promise<DepartmentResponse> {
  return t.request<DepartmentResponse>({ method: 'POST', path: '/v1/departments', body });
}

export function updateDepartment(
  t: Transport,
  departmentId: string,
  body: PatchDepartmentRequest
): Promise<DepartmentResponse> {
  return t.request<DepartmentResponse>({
    method: 'PATCH',
    path: `/v1/departments/${encodeURIComponent(departmentId)}`,
    body,
  });
}

export function deleteDepartment(t: Transport, departmentId: string): Promise<void> {
  return t.request<void>({
    method: 'DELETE',
    path: `/v1/departments/${encodeURIComponent(departmentId)}`,
  });
}
