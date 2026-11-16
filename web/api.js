export class ApiError extends Error {
  constructor(status, detail) {
    // Every call site renders `e.detail`, not `e.message`, so the fallback has to
    // live on `detail` too. An error response with an empty body — which the SWA
    // CLI's own 502 is when the Functions host has died — otherwise renders as a
    // red but completely blank line.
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

  // Not every body that reaches here is JSON. A proxy or the SWA CLI can answer
  // with an HTML error page, and an unguarded JSON.parse then throws a raw
  // SyntaxError — which no caller handles, because every caller tests for
  // ApiError. Convert it instead, so a dead API is reported as a failed request
  // rather than as a broken script.
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      // Keep the real status: nothing downstream branches on it except the
      // 401 test, and reporting an invented one would misdescribe the failure.
      const trimmed = text.trim();
      const snippet = trimmed.length > 120 ? `${trimmed.slice(0, 120)}…` : trimmed;
      throw new ApiError(res.status, `the response body was not JSON: ${snippet}`);
    }
  }

  // problem() in api/src/infra/http.ts returns { error: message } — this is the
  // only field carrying the reason, so read it and nothing else.
  if (!res.ok) throw new ApiError(res.status, data?.error ?? text);
  return data;
}

export const get = (path) => request('GET', path);
export const post = (path, body) => request('POST', path, body);
export const patch = (path, body) => request('PATCH', path, body);
export const del = (path) => request('DELETE', path);
