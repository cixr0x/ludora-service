import { EventEmitter } from 'node:events';

import pg, { type PoolConfig } from 'pg';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';

const databaseUrl = 'postgresql://private-user:private-password@private-host/private-database';
const queryTimeout = () => Object.assign(new Error('private PostgreSQL query error'), { code: '57014' });

type DriverResult = { rows: unknown[] };
type CompleteQuery = (error?: Error, result?: DriverResult) => void;

// Use the actual pg.Pool. Replace only the client that would open a database connection.
function useDriverWithoutDatabase() {
  const checkouts: ((error?: Error) => void)[] = [];
  const queries: { text: string; params?: unknown[]; complete: CompleteQuery }[] = [];
  const auto: { checkout?: boolean; complete?: (complete: CompleteQuery) => void } = {};

  class TestClient extends EventEmitter {
    _queryable = true;
    _ending = false;

    connect(complete: (error?: Error) => void) {
      checkouts.push(complete);
      if (auto.checkout) complete();
    }

    query(text: string, params: unknown[] | undefined, complete: CompleteQuery) {
      queries.push({ text, params, complete });
      auto.complete?.(complete);
    }

    end(complete: () => void) {
      this._ending = true;
      complete();
    }
  }

  class TestPool extends pg.Pool {
    constructor(config: PoolConfig) {
      const options = { ...config, Client: TestClient };
      super(options);
    }
  }

  vi.doMock('pg', () => ({ default: { ...pg, Pool: TestPool } }));
  return { checkouts, queries, auto };
}

async function startApi() {
  const { createDatabase } = await import('./db.js');
  const { createApp } = await import('./app.js');
  const database = createDatabase(databaseUrl);
  return { database, api: request(createApp({ database })) };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.doUnmock('pg');
  vi.resetModules();
});

it('logs a timed-out checkout with the failed request ID and no query execution time', async () => {
  const { checkouts, queries } = useDriverWithoutDatabase();
  const { database, api } = await startApi();
  const now = vi.spyOn(performance, 'now').mockReturnValue(100);
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  const responsePromise = api.get('/api/items/41/related').then(response => response);
  await vi.waitFor(() => expect(checkouts).toHaveLength(1));
  now.mockReturnValue(235);
  checkouts[0](new Error('Connection terminated due to connection timeout', {
    cause: new Error(databaseUrl)
  }));
  const response = await responsePromise;
  await database.close?.();

  expect(response.status).toBe(503);
  expect(response.body).toEqual({ error: { message: 'Database temporarily unavailable' } });
  expect(queries).toHaveLength(0);
  const line = stderr.mock.calls[0][0];
  expect(JSON.parse(line)).toMatchObject({
    event: 'api_request_failed', status: 503, errorCode: 'database_unavailable',
    requestId: response.headers['x-request-id'], databaseStep: 'pool_query',
    databasePool: {
      totalCount: 0, idleCount: 0, waitingCount: 0,
      failedOperation: {
        requestId: response.headers['x-request-id'], sqlFingerprint: expect.stringMatching(/^[0-9a-f]{24}$/),
        stage: 'checkout', checkoutMs: 135, queryMs: null
      },
      activeOperations: [], recentOperations: []
    }
  });
  expect(line).not.toContain(databaseUrl);
});

it('freezes active and just-completed query timings at execution failure', async () => {
  const { checkouts, queries } = useDriverWithoutDatabase();
  const { database, api } = await startApi();
  const now = vi.spyOn(performance, 'now').mockReturnValue(100);
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  const active = api.get('/api/items/41/related').then(response => response);
  await vi.waitFor(() => expect(checkouts).toHaveLength(1));
  now.mockReturnValue(200);
  checkouts[0]();

  const completed = api.get('/api/items/42/related').then(response => response);
  await vi.waitFor(() => expect(checkouts).toHaveLength(2));
  now.mockReturnValue(220);
  checkouts[1]();

  const failed = api.get('/api/items/123456789876/related?unused=private-request-url').then(response => response);
  await vi.waitFor(() => expect(checkouts).toHaveLength(3));
  now.mockReturnValue(250);
  checkouts[2]();

  now.mockReturnValue(300);
  queries[1].complete(undefined, { rows: [] });
  now.mockReturnValue(310);
  queries[2].complete(queryTimeout());
  // Complete before the HTTP error is handled, after the database failure was observed.
  now.mockReturnValue(320);
  queries[0].complete(undefined, { rows: [] });

  const [activeResponse, completedResponse, failedResponse] = await Promise.all([active, completed, failed]);
  await database.close?.();

  expect(activeResponse.status).toBe(200);
  expect(completedResponse.status).toBe(200);
  expect(failedResponse.status).toBe(503);
  expect(queries).toHaveLength(3);
  const line = stderr.mock.calls[0][0];
  const log = JSON.parse(line);
  expect(log).toMatchObject({
    event: 'api_request_failed', status: 503, sqlState: '57014',
    databasePool: {
      totalCount: 3, idleCount: 1, waitingCount: 0,
      failedOperation: {
        requestId: failedResponse.headers['x-request-id'], sqlFingerprint: expect.stringMatching(/^[0-9a-f]{24}$/),
        stage: 'query', checkoutMs: 30, queryMs: 60
      },
      activeOperations: [{
        requestId: activeResponse.headers['x-request-id'], stage: 'query', checkoutMs: 100, queryMs: 110
      }],
      recentOperations: [{
        requestId: completedResponse.headers['x-request-id'], outcome: 'success',
        checkoutMs: 20, queryMs: 80, finishedAgoMs: 10
      }]
    }
  });
  const { failedOperation, activeOperations, recentOperations } = log.databasePool;
  expect(activeOperations[0].sqlFingerprint).toBe(failedOperation.sqlFingerprint);
  expect(recentOperations[0].sqlFingerprint).toBe(failedOperation.sqlFingerprint);
  expect(line).not.toContain(queries[2].text.trim().split('\n')[0]);
  expect(line).not.toMatch(/private-|private PostgreSQL|123456789876/);
});

it('keeps only the newest completed operations within the retention window', async () => {
  const { auto } = useDriverWithoutDatabase();
  const { database, api } = await startApi();
  const now = vi.spyOn(performance, 'now').mockReturnValue(100);
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  auto.checkout = true;
  auto.complete = complete => complete(undefined, { rows: [] });

  for (let index = 0; index < 40; index += 1) {
    now.mockReturnValue(100 + index * 10);
    await database.query('select $1', [index]);
  }

  now.mockReturnValue(500);
  auto.complete = complete => complete(queryTimeout());
  const first = await api.get('/api/items/41/related');
  const firstSnapshot = JSON.parse(stderr.mock.calls[0][0]).databasePool;

  now.mockReturnValue(60_490);
  auto.complete = complete => complete(undefined, { rows: [] });
  await database.query('select $1', [40]);
  now.mockReturnValue(60_500);
  auto.complete = complete => complete(queryTimeout());
  const second = await api.get('/api/items/41/related');
  const secondSnapshot = JSON.parse(stderr.mock.calls[1][0]).databasePool;
  await database.close?.();

  expect(first.status).toBe(503);
  expect(second.status).toBe(503);
  expect(firstSnapshot).toBeDefined();
  expect(secondSnapshot).toBeDefined();
  expect(JSON.stringify(firstSnapshot).length).toBeLessThan(8_000);
  expect(firstSnapshot.recentOperations).toHaveLength(16);
  expect(firstSnapshot.recentOperations[0].finishedAgoMs).toBe(10);
  expect(firstSnapshot.recentOperations.at(-1).finishedAgoMs).toBe(160);
  expect(secondSnapshot.recentOperations).toEqual([
    expect.objectContaining({ outcome: 'success', finishedAgoMs: 10 })
  ]);
  expect(secondSnapshot.recentOperations[0].sqlFingerprint).not.toBe(secondSnapshot.failedOperation.sqlFingerprint);
});

it('reports pending checkouts when backpressure rejects a request before dispatch', async () => {
  const { auto, queries } = useDriverWithoutDatabase();
  const { database, api } = await startApi();
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(performance, 'now').mockReturnValue(100);
  auto.checkout = true;
  const pending = Array.from({ length: 22 }, (_, index) => database.query('select $1', [index]));
  const response = await api.get('/api/items/41/related');
  const dispatched = queries.length;
  auto.complete = complete => complete(undefined, { rows: [] });
  for (const { complete } of queries.slice()) complete(undefined, { rows: [] });
  await Promise.all(pending);
  await database.close?.();

  expect(response.status).toBe(503);
  expect(dispatched).toBe(10);
  expect(queries).toHaveLength(22);
  const line = stderr.mock.calls[0][0];
  const log = JSON.parse(line);
  expect(log).not.toHaveProperty('databaseStep');
  const snapshot = log.databasePool;
  expect(snapshot).toMatchObject({
    totalCount: 10, idleCount: 0, waitingCount: 12,
    failedOperation: {
      requestId: response.headers['x-request-id'], stage: 'backpressure', checkoutMs: null, queryMs: null
    },
    recentOperations: []
  });
  expect(snapshot.activeOperations).toHaveLength(22);
  expect(snapshot.activeOperations.filter((operation: { stage: string }) => operation.stage === 'checkout'))
    .toEqual(Array(12).fill(expect.objectContaining({ checkoutMs: 0, queryMs: null })));
  expect(line.length).toBeLessThan(8_000);
});

it('keeps the existing database step for a checkout error that returns 500', async () => {
  const { checkouts, queries } = useDriverWithoutDatabase();
  const { database, api } = await startApi();
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  const responsePromise = api.get('/api/items/41/related').then(response => response);
  await vi.waitFor(() => expect(checkouts).toHaveLength(1));
  checkouts[0](Object.assign(new Error('private connection address'), { code: 'ECONNREFUSED' }));
  const response = await responsePromise;
  await database.close?.();

  expect(response.status).toBe(500);
  expect(queries).toHaveLength(0);
  const log = JSON.parse(stderr.mock.calls[0][0]);
  expect(log).toMatchObject({ errorSource: 'database', transportCode: 'ECONNREFUSED', databaseStep: 'pool_query' });
  expect(log).not.toHaveProperty('databasePool');
});

it('records a late checkout failure without restarting history retention after close', async () => {
  const { auto, queries } = useDriverWithoutDatabase();
  const { database } = await startApi();
  const { apiFailureDiagnostics } = await import('./apiFailureDiagnostics.js');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  auto.checkout = true;

  const running = Array.from({ length: 10 }, () => database.query('select 1'));
  let checkoutError: unknown;
  const checkout = database.query('select 2').catch((error: unknown) => {
    checkoutError = error;
  });
  const closing = database.close?.();
  for (const { complete } of queries) complete(undefined, { rows: [] });
  await Promise.all(running);
  await closing;

  await vi.advanceTimersByTimeAsync(14_999);
  expect(checkoutError).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(checkoutError).toMatchObject({ message: 'timeout exceeded when trying to connect' });
  await checkout;
  expect(apiFailureDiagnostics(checkoutError, true)).toMatchObject({
    databaseStep: 'pool_query',
    databasePool: {
      failedOperation: { stage: 'checkout', queryMs: null },
      activeOperations: [], recentOperations: []
    }
  });
  expect(vi.getTimerCount()).toBe(0);
});

it('preserves the ordinary error log for a database error outside the 503 path', async () => {
  const { auto } = useDriverWithoutDatabase();
  const { database, api } = await startApi();
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  auto.checkout = true;
  const error = Object.assign(new Error('private transport error'), { code: 'ECONNRESET' });
  auto.complete = complete => complete(error);

  await expect(database.query('select 1')).rejects.toBe(error);
  const response = await api.get('/api/items/41/related');
  await database.close?.();

  expect(response.status).toBe(500);
  const log = JSON.parse(stderr.mock.calls[0][0]);
  expect(log).toMatchObject({ errorSource: 'database', transportCode: 'ECONNRESET', databaseStep: 'pool_query' });
  expect(log).not.toHaveProperty('databasePool');
});
