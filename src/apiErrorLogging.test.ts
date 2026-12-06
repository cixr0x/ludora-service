import request from 'supertest';
import { expect, it, vi } from 'vitest';

import { createApp } from './app.js';

const proxyId = 'a123456789abcdef0123456789abcdef';

it('logs a failed public request with safe metadata and an exposed request ID', async () => {
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const database = { query: async () => { throw new Error('secret database message'); } };
    const response = await request(createApp({ database, corsOrigin: 'http://127.0.0.1:5175' }))
      .get('/api/items/123?prompt=secret-input')
      .set('Origin', 'http://127.0.0.1:5175')
      .set('X-Request-Id', 'caller-supplied-id');

    expect(response.status).toBe(500);
    expect(response.headers['access-control-expose-headers']).toBe('X-Request-Id');
    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const line = stderr.mock.calls[0][0];
    expect(JSON.parse(line)).toMatchObject({
      event: 'api_request_failed', requestId: response.headers['x-request-id'], method: 'GET',
      status: 500, route: '/api/items/:id', durationMs: expect.any(Number), errorCode: 'http_500',
      errorSource: 'application', errorType: 'Error'
    });
    expect(line).not.toMatch(/secret|caller-supplied|\/api\/items\/123/);
  } finally {
    stderr.mockRestore();
  }
});

it('shares a trusted proxy ID and records structured PostgreSQL diagnostics', async () => {
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const database = { query: async () => { throw Object.assign(new Error('SELECT secret'), { code: '57014', detail: 'private detail' }); } };
    const response = await request(createApp({ database, trustProxyRequestId: true }))
      .get('/api/items/456/related?secret=1')
      .set('X-Ludora-Request-Id', proxyId);

    expect(response.status).toBe(503);
    expect(response.headers['x-request-id']).toBe(proxyId);
    const line = stderr.mock.calls[0][0];
    expect(JSON.parse(line)).toMatchObject({
      requestId: proxyId, route: '/api/items/:id/related', errorCode: 'database_unavailable',
      errorSource: 'database', sqlState: '57014'
    });
    expect(line).not.toMatch(/secret|private detail|456\/related/);
  } finally {
    stderr.mockRestore();
  }
});

it('only trusts the dedicated request ID header when explicitly configured', async () => {
  const database = { query: async () => ({ rows: [] }) };
  const direct = await request(createApp({ database })).get('/api/health').set('X-Ludora-Request-Id', proxyId);
  expect(direct.headers['x-request-id']).not.toBe(proxyId);
  const caller = await request(createApp({ database, trustProxyRequestId: true })).get('/api/health').set('X-Request-Id', proxyId);
  expect(caller.headers['x-request-id']).not.toBe(proxyId);
});

it('accepts safe browser failure metadata and rejects additional fields', async () => {
  const stdout = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const api = request(createApp({ database: { query: async () => ({ rows: [] }) } }));
    const report = { operation: 'items', method: 'GET', kind: 'network' };
    expect((await api.post('/api/client-errors').send(report)).status).toBe(204);
    expect((await api.post('/api/client-errors').send({ ...report, url: 'https://secret.test' })).status).toBe(400);
    const diagnostic = { ...report, endpoint: '/api/items/:id/related', durationMs: 125, requestId: proxyId };
    expect((await api.post('/api/client-errors').send(diagnostic)).status).toBe(204);
    expect((await api.post('/api/client-errors').send({ ...diagnostic, endpoint: '/api/items/secret-token' })).status).toBe(400);
    expect((await api.post('/api/client-errors').send({ ...diagnostic, durationMs: -1 })).status).toBe(400);
    expect(stdout).toHaveBeenCalledTimes(2);
    expect(JSON.parse(stdout.mock.calls[0][0])).toMatchObject({ event: 'browser_api_request_failed', ...report });
    expect(JSON.parse(stdout.mock.calls[1][0])).toMatchObject({ event: 'browser_api_request_failed', ...diagnostic });
  } finally {
    stdout.mockRestore();
  }
});

it.each(['/api/items/discovery', '/api/items/discovery/guide', '/api/items/discovery/popular'])('accepts the browser diagnostic label %s without a query', async (endpoint) => {
  const stdout = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const api = request(createApp({ database: { query: async () => ({ rows: [] }) } }));
    const report = { operation: 'items', method: 'GET', kind: 'network', endpoint };
    expect((await api.post('/api/client-errors').send(report)).status).toBe(204);
    expect((await api.post('/api/client-errors').send({ ...report, endpoint: `${endpoint}?private=secret` })).status).toBe(400);
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout.mock.calls[0][0])).toMatchObject({ event: 'browser_api_request_failed', ...report });
  } finally {
    stdout.mockRestore();
  }
});
