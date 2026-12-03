import type { FeatureKey, FeatureRoute } from './access';
import { ApiError } from './errors';
import type { Transport, TransportRequest } from './http';

export interface TransportRouter {
  readonly auth: Transport;
  forFeature(key: FeatureKey): Transport;
}

export interface TransportRouterOptions {
  auth: Transport;
  api: Transport;
  demo: Transport | null;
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
  };
}
