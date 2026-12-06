import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import express, { type ErrorRequestHandler, type RequestHandler } from 'express';

import { browserApiEndpoints } from './browserApiEndpoints.js';

export const requestIdHeader = 'X-Request-Id';

const activeRequestId = new AsyncLocalStorage<string>();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const nginxRequestId = /^[0-9a-f]{32}$/;
const loopbackPeers = new Set(['127.0.0.1', '::ffff:127.0.0.1', '::1']);
const reportKeys = new Set(['operation', 'method', 'kind', 'status', 'requestId', 'endpoint', 'durationMs']);
const reportMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const networkTimeoutCodes = new Set(['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

export function currentRequestId(): string | undefined {
  return activeRequestId.getStore();
}

function writeFailure(event: string, level: 'error' | 'warn', fields: Record<string, unknown>): void {
  console[level](JSON.stringify({ event, level, ...fields }));
}

export function observeApiErrors(routePrefix = '', trustProxyRequestId = false): RequestHandler {
  return (request, response, next) => {
    const proxyId = request.get('X-Ludora-Request-Id') ?? '';
    const requestId = trustProxyRequestId && loopbackPeers.has(request.socket.remoteAddress ?? '') &&
      nginxRequestId.test(proxyId) ? proxyId : randomUUID();
    const startedAt = performance.now();
    response.setHeader(requestIdHeader, requestId);
    response.once('finish', () => {
      const status = response.statusCode;
      if (status < 400 || response.locals.skipApiFailureLog) return;

      const template = request.route?.path;
      writeFailure('api_request_failed', status >= 500 ? 'error' : 'warn', {
        requestId,
        method: request.method,
        route: typeof template === 'string' ? `${routePrefix}${template}` : '(unmatched)',
        status,
        durationMs: Math.round(performance.now() - startedAt),
        ...(status >= 500 ? response.locals.apiFailureDetails : undefined),
        errorCode: response.locals.apiFailureCode ?? `http_${status}`
      });
    });
    activeRequestId.run(requestId, next);
  };
}

// Reports already emit their own event. Keep invalid or rate-limited submissions from creating API failure records.
export const suppressApiFailureLog: RequestHandler = (_request, response, next) => {
  response.locals.skipApiFailureLog = true;
  next();
};

export function createClientErrorReportHandlers(operations: readonly string[]) {
  const allowedOperations = new Set(operations);
  let windowEndsAt = 0;
  let remaining = 0;

  const boundReports: RequestHandler = (_request, response, next) => {
    const now = Date.now();
    if (now >= windowEndsAt) {
      windowEndsAt = now + 60_000;
      remaining = 120;
    }
    if (remaining === 0) {
      response.setHeader('Retry-After', String(Math.ceil((windowEndsAt - now) / 1_000))).sendStatus(429);
      return;
    }
    remaining -= 1;
    next();
  };

  const recordReport: RequestHandler = (request, response) => {
    const report = request.body as Record<string, unknown> | undefined;
    if (!report || typeof report !== 'object' || Array.isArray(report) ||
        Object.keys(report).some((key) => !reportKeys.has(key))) {
      response.sendStatus(400);
      return;
    }

    const { operation, method, kind, status, requestId, endpoint, durationMs } = report;
    if (typeof operation !== 'string' || !allowedOperations.has(operation) ||
        typeof method !== 'string' || !reportMethods.has(method) ||
        (kind !== 'http' && kind !== 'network' && kind !== 'timeout' && kind !== 'invalid_response') ||
        (kind === 'http' && (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599)) ||
        (kind !== 'http' && status !== undefined) ||
        (requestId !== undefined && (typeof requestId !== 'string' || !(uuid.test(requestId) || nginxRequestId.test(requestId)))) ||
        (endpoint !== undefined && (typeof endpoint !== 'string' || !browserApiEndpoints.has(endpoint))) ||
        (durationMs !== undefined && (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0))) {
      response.sendStatus(400);
      return;
    }

    writeFailure('browser_api_request_failed', 'warn', { operation, method, kind, status, requestId, endpoint, durationMs });
    response.status(204).end();
  };

  const handleParseError: ErrorRequestHandler = (error, _request, response, _next) => {
    const status = error?.status;
    response.sendStatus(status === 413 || status === 415 ? status : 400);
  };

  return [boundReports, express.json({ limit: '1kb', inflate: false }), recordReport, handleParseError] as const;
}

export async function fetchFromProvider(
  provider: string,
  operation: string,
  attempt: number,
  input: Parameters<typeof fetch>[0],
  init?: RequestInit
): Promise<Response> {
  const startedAt = performance.now();
  try {
    const response = await fetch(input, init);
    if (!response.ok) {
      logOutboundFailure({ provider, operation, attempt, startedAt, kind: 'http', status: response.status });
    }
    return response;
  } catch (error) {
    logOutboundException(provider, operation, attempt, startedAt, error);
    throw error;
  }
}

export async function readProviderResponse<T>(provider: string, operation: string, attempt: number, read: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  try {
    return await read();
  } catch (error) {
    logOutboundException(provider, operation, attempt, startedAt, error);
    throw error;
  }
}

function logOutboundException(provider: string, operation: string, attempt: number, startedAt: number, error: unknown): void {
  const name = error instanceof Error ? error.name : undefined;
  if (name === 'AbortError') return;
  const cause = error instanceof Error ? error.cause as { code?: unknown } | undefined : undefined;
  const timedOut = name === 'TimeoutError' || (typeof cause?.code === 'string' && networkTimeoutCodes.has(cause.code));
  const kind = timedOut ? 'timeout' : name === 'SyntaxError' ? 'invalid_response' : 'network';
  logOutboundFailure({ provider, operation, attempt, startedAt, kind });
}

function logOutboundFailure({ startedAt, ...fields }: {
  startedAt: number;
  provider: string;
  operation: string;
  attempt: number;
  kind: 'http' | 'timeout' | 'network' | 'invalid_response';
  status?: number;
}): void {
  writeFailure('outbound_api_request_failed', 'error', {
    ...fields,
    requestId: currentRequestId(),
    durationMs: Math.round(performance.now() - startedAt)
  });
}
