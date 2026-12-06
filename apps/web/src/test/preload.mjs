import { plugin } from 'bun';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const domModulePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'dom.ts'
);

const resetRegistryPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../store/resetRegistry.ts'
);

plugin({
  name: 'achilles-dom-test',
  setup(build) {
    build.onLoad({ filter: /\.dom\.test\.tsx$/ }, async (args) => {
      const { attachDom } = await import(domModulePath);
      attachDom();

      const source = await Bun.file(args.path).text();
      const footer = [
        `import { afterAll as __afterAll, afterEach as __afterEach, beforeAll as __beforeAll } from 'bun:test';`,
        `import { attachDom as __attachDom, detachDom as __detachDom, resetDom as __resetDom } from ${JSON.stringify(domModulePath)};`,
        `let __previousActEnv;`,
        `__beforeAll(() => {`,
        `  __attachDom();`,
        `  __previousActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;`,
        `  globalThis.IS_REACT_ACT_ENVIRONMENT = true;`,
        `});`,
        `__afterEach(async () => {`,
        `  await __resetDom();`,
        `});`,
        `__afterAll(async () => {`,
        `  await __resetDom();`,
        // React's scheduler may still hold a queued task (a toast timer, a dialog transition). It
        // reads window.event when it runs, so let it run before the DOM globals are removed.
        `  await new Promise((resolve) => setTimeout(resolve, 50));`,
        `  if (__previousActEnv === undefined) {`,
        `    delete globalThis.IS_REACT_ACT_ENVIRONMENT;`,
        `  } else {`,
        `    globalThis.IS_REACT_ACT_ENVIRONMENT = __previousActEnv;`,
        `  }`,
        `  __detachDom();`,
        `});`,
      ].join('\n');

      return {
        contents: `${source}\n${footer}`,
        loader: 'tsx',
      };
    });

    // Plain (non-DOM) unit tests get the same store reset: module-level uiStore and chatNav state
    // would otherwise leak across tests when Bun shuffles test and file order.
    build.onLoad({ filter: /\.test\.ts$/ }, async (args) => {
      const source = await Bun.file(args.path).text();
      const footer = [
        `import { afterEach as __afterEachStores } from 'bun:test';`,
        `import { resetAllStores as __resetAllStores } from ${JSON.stringify(resetRegistryPath)};`,
        `__afterEachStores(() => { __resetAllStores(); });`,
      ].join('\n');

      return {
        contents: `${source}\n${footer}`,
        loader: 'ts',
      };
    });
  },
});
