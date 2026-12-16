// Egress opens the page with `?layout=speaker&url=<ws url>&token=<egress token>`. The values never go
// into a message: a log line names the parameter, not its value.

export interface TemplateParams {
  url: string;
  token: string;
}

export type TemplateParamsResult =
  | { ok: true; params: TemplateParams }
  | { ok: false; reason: string; logLine: string };

export const MISSING_PARAMS_REASON = 'This recording link is missing its room details.';

export function readTemplateParams(search: string): TemplateParamsResult {
  const query = new URLSearchParams(search);
  const url = query.get('url') ?? '';
  const token = query.get('token') ?? '';
  if (url === '' || token === '') {
    return {
      ok: false,
      reason: MISSING_PARAMS_REASON,
      logLine: 'recording template: the url or token parameter is missing',
    };
  }
  return { ok: true, params: { url, token } };
}
