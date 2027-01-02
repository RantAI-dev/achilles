// Stands in for ./demoRuntime.ts in an api-only build (see vite.config.ts). It must never import
// anything from src/demo/ or src/data/seedData.ts.
import type { DemoRuntime } from './demoRuntimeTypes';

export const demoRuntime: DemoRuntime | null = null;

export const demoStore: null = null;
