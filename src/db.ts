import { createHash } from 'node:crypto';

import pg, { type PoolClient, type PoolConfig } from 'pg';

import { currentRequestId } from './apiErrorLogging.js';
import { recordDatabaseFailure } from './apiFailureDiagnostics.js';

export type QueryResult = {
  rows: unknown[];
};

export type Database = {
  query(text: string, params?: unknown[]): Promise<QueryResult>;
  close?(): Promise<void>;
};

type OperationIdentity = { requestId: string | undefined; sqlFingerprint: string };
type ActiveOperation = OperationIdentity & { startedAt: number; queryStartedAt?: number };
type OperationTimings = OperationIdentity & {
  stage: 'checkout' | 'query' | 'backpressure';
  checkoutMs: number | null;
  queryMs: number | null;
};
type FinishedOperation = OperationTimings & { outcome: 'success' | 'failure' };

export type DatabasePoolSnapshot = {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  failedOperation: OperationTimings;
  activeOperations: OperationTimings[];
  recentOperations: (FinishedOperation & { finishedAgoMs: number })[];
};

type CheckoutCallback = Parameters<pg.Pool['connect']>[0];
const maxPoolConnections = 10;
const maxWaitingOperations = 12;
const maxActiveOperationsInLog = maxPoolConnections + maxWaitingOperations;
const maxRecentOperations = 16;
const recentOperationWindowMs = 60_000;

function operationTimings({ startedAt, queryStartedAt, ...identity }: ActiveOperation, now: number): OperationTimings {
  return {
    ...identity,
    stage: queryStartedAt === undefined ? 'checkout' : 'query',
    checkoutMs: Math.round((queryStartedAt ?? now) - startedAt),
    queryMs: queryStartedAt === undefined ? null : Math.round(now - queryStartedAt)
  };
}

class DatabasePool extends pg.Pool {
  private startingOperation?: ActiveOperation;
  private readonly activeOperations = new Set<ActiveOperation>();
  private readonly checkedOutOperations = new WeakMap<PoolClient, ActiveOperation>();
  private readonly recentOperations: { finishedAt: number; operation: FinishedOperation }[] = [];
  private pruneTimer?: NodeJS.Timeout;

  constructor(config: PoolConfig) {
    super(config);
    // pg emits release at query completion, before evicting the client or servicing another checkout.
    this.on('release', (error: Error | undefined, client: PoolClient) => {
      const operation = this.checkedOutOperations.get(client);
      if (operation) {
        this.checkedOutOperations.delete(client);
        this.finishOperation(operation, error);
      }
    });
  }

  async runQuery(text: string, params?: unknown[]): Promise<QueryResult> {
    const overloaded = this.waitingCount >= maxWaitingOperations;
    const operation: ActiveOperation = {
      requestId: currentRequestId(),
      sqlFingerprint: createHash('sha256').update(text).digest('hex').slice(0, 24),
      startedAt: performance.now()
    };
    if (overloaded) {
      const error = Object.assign(new Error('Database pool is busy'), { code: 'LUDORA_DB_BUSY' });
      const { requestId, sqlFingerprint } = operation;
      recordDatabaseFailure(error, {
        snapshot: this.snapshot({
          requestId, sqlFingerprint, stage: 'backpressure', checkoutMs: null, queryMs: null
        }, performance.now())
      });
      throw error;
    }

    this.activeOperations.add(operation);
    try {
      const result = await this.dispatchQuery(operation, text, params);
      return { rows: result.rows };
    } catch (error) {
      // Handle errors thrown before the driver reaches a checkout or release callback.
      if (this.activeOperations.has(operation)) this.finishOperation(operation, error);
      throw error;
    }
  }

  private dispatchQuery(operation: ActiveOperation, text: string, params?: unknown[]) {
    // pg.Pool.query calls connect synchronously. Its callback can run later under a different request.
    const previousOperation = this.startingOperation;
    this.startingOperation = operation;
    try {
      return this.query(text, params);
    } finally {
      this.startingOperation = previousOperation;
    }
  }

  override connect(): Promise<PoolClient>;
  override connect(callback: CheckoutCallback): void;
  override connect(callback?: CheckoutCallback): Promise<PoolClient> | void {
    if (!callback) return super.connect();
    const operation = this.startingOperation;
    if (!operation) return super.connect(callback);

    return super.connect((error, client, release) => {
      if (error) this.finishOperation(operation, error);
      if (client) {
        operation.queryStartedAt = performance.now();
        this.checkedOutOperations.set(client, operation);
      }
      callback(error, client, release);
    });
  }

  private finishOperation(operation: ActiveOperation, error: unknown): void {
    this.activeOperations.delete(operation);
    const now = performance.now();
    const timings = operationTimings(operation, now);
    this.pruneHistory(now);
    if (error instanceof Error) {
      recordDatabaseFailure(error, {
        databaseStep: 'pool_query',
        snapshot: isDatabaseUnavailable(error) ? this.snapshot(timings, now) : undefined
      });
    }
    // Queued checkouts can time out after pg has closed the pool.
    if (this.ended) return;
    if (this.recentOperations.length === maxRecentOperations) this.recentOperations.shift();
    this.recentOperations.push({ finishedAt: now, operation: { ...timings, outcome: error ? 'failure' : 'success' } });
    this.scheduleHistoryPrune(now);
  }

  private snapshot(failedOperation: OperationTimings, now: number): DatabasePoolSnapshot {
    this.pruneHistory(now);
    return {
      totalCount: this.totalCount,
      idleCount: this.idleCount,
      waitingCount: this.waitingCount,
      failedOperation,
      activeOperations: Array.from(this.activeOperations).slice(0, maxActiveOperationsInLog)
        .map(operation => operationTimings(operation, now)),
      recentOperations: this.recentOperations.map(({ finishedAt, operation }) => ({
        ...operation, finishedAgoMs: Math.round(now - finishedAt)
      })).reverse()
    };
  }

  private pruneHistory(now: number): void {
    while (this.recentOperations[0]?.finishedAt <= now - recentOperationWindowMs) {
      this.recentOperations.shift();
    }
  }

  private scheduleHistoryPrune(now: number): void {
    const oldest = this.recentOperations[0];
    if (this.pruneTimer || !oldest) return;
    this.pruneTimer = setTimeout(() => {
      this.pruneTimer = undefined;
      const now = performance.now();
      this.pruneHistory(now);
      this.scheduleHistoryPrune(now);
    }, Math.ceil(oldest.finishedAt + recentOperationWindowMs - now)).unref();
  }

  async close(): Promise<void> {
    await this.end();
    clearTimeout(this.pruneTimer);
    this.pruneTimer = undefined;
    this.recentOperations.length = 0;
  }
}

export function createDatabase(databaseUrl: string): Database {
  const pool = new DatabasePool(databaseConfig(databaseUrl, maxPoolConnections, 16_000));
  pool.on('error', (error) => {
    console.error('Idle PostgreSQL connection failed', error.name);
  });
  return {
    query: (text, params) => pool.runQuery(text, params),
    close: () => pool.close()
  };
}

export function isDatabaseUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = (error as Error & { code?: string }).code;
  return (
    code === 'LUDORA_DB_BUSY' ||
    code === '57014' || // Query cancelled.
    code === '55P03' || // Lock timeout.
    code === '25P03' || // Idle transaction timeout.
    code === '53300' || // Server connection limit.
    code === '57P03' || // Server cannot accept connections now.
    error.message === 'timeout exceeded when trying to connect' ||
    error.message === 'Connection terminated due to connection timeout'
  );
}

function databaseConfig(databaseUrl: string, max: number, statementTimeout: number): PoolConfig {
  const deadlines = {
    statement_timeout: statementTimeout,
    lock_timeout: 2_000,
    idle_in_transaction_session_timeout: 60_000
  };
  const fragmentStart = databaseUrl.indexOf('#');
  const queryEnd = fragmentStart === -1 ? databaseUrl.length : fragmentStart;
  const queryStart = databaseUrl.indexOf('?');
  const hasQuery = !databaseUrl.startsWith('/') && queryStart >= 0 && queryStart < queryEnd;
  const params = new URLSearchParams(hasQuery ? databaseUrl.slice(queryStart + 1, queryEnd) : '');
  const suppliedOptions = params.getAll('options').at(-1) || process.env.PGOPTIONS;
  const reservedParams = ['options', 'connectionTimeoutMillis', ...Object.keys(deadlines)];
  let connectionString = databaseUrl;

  // node-postgres applies URL settings after PoolConfig, so remove conflicting keys.
  if (reservedParams.some((key) => params.has(key))) {
    for (const key of reservedParams) {
      params.delete(key);
    }
    const query = params.toString();
    connectionString = databaseUrl.slice(0, queryStart) + (query ? `?${query}` : '') + databaseUrl.slice(queryEnd);
  }

  // Keep unrelated startup options, with the service deadlines last.
  const deadlineOptions = Object.entries(deadlines).map(([key, value]) => `-c ${key}=${value}`);
  const config: PoolConfig = {
    connectionString,
    max,
    connectionTimeoutMillis: 15_000,
    ...deadlines,
    options: [suppliedOptions, ...deadlineOptions].filter(Boolean).join(' ')
  };

  if (process.env.PGSSLMODE === 'no-verify') {
    config.ssl = {
      rejectUnauthorized: false
    };
  }

  return config;
}
