import type { HttpResponseInit } from '@azure/functions';

export function json(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponseInit {
  return { status, jsonBody: body, headers };
}

export function problem(status: number, message: string): HttpResponseInit {
  return { status, jsonBody: { error: message } };
}
