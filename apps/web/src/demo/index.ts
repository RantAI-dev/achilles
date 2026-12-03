import type { DemoRuntime } from '../api/demoRuntimeTypes';
import { seedWorkspaceDataSource } from './seedDataSource';

export function createDemoRuntime(): DemoRuntime {
  return { seedDataSource: seedWorkspaceDataSource };
}
