// The one door from the app into src/demo/. In an api-only build vite.config.ts resolves every
// import of this file to ./noDemoRuntime.ts, so no demo code or fixture reaches that bundle.
import { createDemoRuntime } from '../demo';
import { DemoStore } from '../demo/store';
import workspaceContent from '../demo/fixtures/workspace-content.json';
import type { WorkspaceAssetContent } from '../types/workspaceAssetContent';
import type { DemoRuntime } from './demoRuntimeTypes';

const store = new DemoStore();

/** The store behind `demoRuntime`, for test harnesses that must look behind the API. */
export const demoStore = store;

// Typed as nullable so callers handle the api-only build, where this is null.
export const demoRuntime: DemoRuntime | null = {
  ...createDemoRuntime(store),
  workspaceContent: workspaceContent as Record<string, WorkspaceAssetContent>,
};
