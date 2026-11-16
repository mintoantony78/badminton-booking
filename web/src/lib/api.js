export class ApiError extends Error {
  constructor(status, detail) {
    // Every caller renders `e.detail`, not `e.message`, so the fallback has to
    // live on `detail` too. An error response with an empty body — which a
    // proxy's own 502 is when the API has died — otherwise renders as a red
    // but completely blank line.
    const text = detail || `the API returned ${status} with no message`;
    super(text);
    this.status = status;
    this.detail = text;
  }
}

async function request(method, path, body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });

  if (res.status === 204) return null;

  const text = await res.text();

  // Not every body that reaches here is JSON. A proxy can answer with an HTML
  // error page, and an unguarded JSON.parse then throws a raw SyntaxError —
  // which no caller handles, because every caller tests for ApiError.
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      const trimmed = text.trim();
      const snippet = trimmed.length > 120 ? `${trimmed.slice(0, 120)}…` : trimmed;
      throw new ApiError(res.status, `the response body was not JSON: ${snippet}`);
    }
  }

  // The API's problem() answers { error: message } — the only field carrying the reason.
  if (!res.ok) throw new ApiError(res.status, data?.error ?? text);
  return data;
}

export const get = (path) => request('GET', path);
export const post = (path, body) => request('POST', path, body);
export const patch = (path, body) => request('PATCH', path, body);
export const del = (path) => request('DELETE', path);

/** The words to show for a failed request. */
export const failed = (e) => (e instanceof ApiError ? e.detail : String(e?.message ?? e));
