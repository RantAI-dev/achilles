import type { FeatureKey, FeatureRoute } from './access';
import { ApiError } from './errors';
import type { FetchLike, Transport, TransportRequest } from './http';

export interface TransportRouter {
  readonly auth: Transport;
  forFeature(key: FeatureKey): Transport;
  /**
   * A fetch for absolute URLs outside `/v1` that one feature's calls hand out, such as presigned blob
   * uploads and downloads. The api door uses the browser fetch without cookies; the demo door answers
   * them in process.
   */
  external(key: FeatureKey): FetchLike;
}

export interface TransportRouterOptions {
  auth: Transport;
  api: Transport;
  demo: Transport | null;
  /** Fetch for absolute URLs on the api door. */
  apiExternal?: FetchLike;
  /** Fetch for absolute URLs on the demo door (the demo `/v1` fetch). */
  demoExternal?: FetchLike | null;
  route: (key: FeatureKey) => FeatureRoute;
}

function notFoundError(): ApiError {
  return new ApiError({
    status: 404,
    code: 'not_found',
    message: 'Not found.',
  });
}

/**
 * Routes each feature's requests on every call, so capability updates take effect immediately and
 * hidden features never touch the network or the demo transport.
 */
export function createTransportRouter(options: TransportRouterOptions): TransportRouter {
  const { auth, api, demo, route } = options;
  const apiExternal: FetchLike =
    options.apiExternal ?? ((input, init) => globalThis.fetch(input, { ...init, credentials: 'omit' }));
  const demoExternal = options.demoExternal ?? null;

  return {
    auth,
    forFeature(key: FeatureKey): Transport {
      return {
        async request<T>(req: TransportRequest): Promise<T> {
          const target = route(key);
          if (target === 'api') {
            return api.request<T>(req);
          }
          if (target === 'demo') {
            if (demo === null) {
              throw notFoundError();
            }
            return demo.request<T>(req);
          }
          throw notFoundError();
        },
      };
    },
    external(key: FeatureKey): FetchLike {
      return async (input, init) => {
        const target = route(key);
        if (target === 'api') return apiExternal(input, init);
        if (target === 'demo' && demoExternal !== null) return demoExternal(input, init);
        throw notFoundError();
      };
    },
  };
}
