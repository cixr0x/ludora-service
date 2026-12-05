import request from 'supertest';
import { expect, it, vi } from 'vitest';

import { createApp } from './app.js';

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
      status: 500, route: '/api/items/:id', durationMs: expect.any(Number), errorCode: 'http_500'
    });
    expect(line).not.toMatch(/secret|caller-supplied|\/api\/items\/123/);
  } finally {
    stderr.mockRestore();
  }
});

it('accepts safe browser failure metadata and rejects additional fields', async () => {
  const stdout = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const api = request(createApp({ database: { query: async () => ({ rows: [] }) } }));
    const report = { operation: 'items', method: 'GET', kind: 'network' };
    expect((await api.post('/api/client-errors').send(report)).status).toBe(204);
    expect((await api.post('/api/client-errors').send({ ...report, url: 'https://secret.test' })).status).toBe(400);
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout.mock.calls[0][0])).toMatchObject({ event: 'browser_api_request_failed', ...report });
  } finally {
    stdout.mockRestore();
  }
});
