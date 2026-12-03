/**
 * The request and response shapes every route handler works with. Handlers
 * are plain async functions from one to the other, independent of Express, so
 * they can be unit-tested by passing a literal object; src/server.ts adapts
 * them onto Express.
 */
export interface HttpRequest {
  method: string;
  /** The absolute URL, including the query string. */
  url: string;
  headers: { get(name: string): string | null };
  params: Record<string, string | undefined>;
  /** The caller's address, as Express reports it (honours TRUST_PROXY). */
  ip?: string;
  /** The parsed JSON body; rejects when the body is missing or not JSON. */
  json(): Promise<unknown>;
}

export interface HttpResponseInit {
  status?: number;
  jsonBody?: unknown;
  headers?: Record<string, string>;
}

export type Handler = (req: HttpRequest) => Promise<HttpResponseInit>;

export interface Route {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Express-style, relative to /api — e.g. `slots/:id/book`. */
  path: string;
  handler: Handler;
}

/** Every route, in registration order. Filled in by importing src/routes/*. */
export const routes: Route[] = [];

export function route(method: Route['method'], path: string, handler: Handler): void {
  routes.push({ method, path, handler });
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponseInit {
  return { status, jsonBody: body, headers };
}

export function problem(status: number, message: string): HttpResponseInit {
  return { status, jsonBody: { error: message } };
}
