import cors from 'cors';
import express, { Router, type ErrorRequestHandler, type Express } from 'express';

import { createClientErrorReportHandlers, observeApiErrors, requestIdHeader, suppressApiFailureLog } from './apiErrorLogging.js';
import { apiFailureDiagnostics } from './apiFailureDiagnostics.js';
import { isDatabaseUnavailable, type Database } from './db.js';
import type { EmbeddingClient } from './embeddings.js';
import type { LudoscopioInterpreter } from './ludoscopio.js';
import {
  createPublicApiRateLimiter,
  createStrictPublicApiRateLimiter,
  type RateLimitOptions
} from './rateLimit.js';
import { createCatalogRouter } from './routes/catalog.js';
import { createContactRouter } from './routes/contact.js';
import { createEventsRouter } from './routes/events.js';
import { createHealthRouter } from './routes/health.js';
import { createPublishedRouteRouter } from './routes/publishedRoutes.js';

type HttpError = Error & {
  status?: number;
  type?: string;
};

type CreateAppOptions = {
  database: Database;
  corsOrigin?: string | string[];
  embeddingClient?: EmbeddingClient;
  embeddingModel?: string;
  ludoscopioInterpreter?: LudoscopioInterpreter;
  publicApiRateLimit?: RateLimitOptions;
  publicApiStrictRateLimit?: RateLimitOptions;
  trustProxy?: boolean;
  trustProxyRequestId?: boolean;
  publishedSiteRoot?: string;
};

export function createApp({
  database,
  corsOrigin,
  embeddingClient,
  embeddingModel,
  ludoscopioInterpreter,
  publicApiRateLimit,
  publicApiStrictRateLimit,
  trustProxy,
  trustProxyRequestId,
  publishedSiteRoot
}: CreateAppOptions): Express {
  const app = express();
  const api = Router();

  if (typeof trustProxy === 'boolean') {
    app.set('trust proxy', trustProxy ? 1 : false);
  }

  app.use('/api', observeApiErrors('/api', trustProxyRequestId));
  app.use(cors({ origin: corsOrigin, exposedHeaders: [requestIdHeader] }));
  api.post(
    '/client-errors',
    suppressApiFailureLog,
    createStrictPublicApiRateLimiter({ max: 10, windowMs: 60_000 }),
    ...createClientErrorReportHandlers(['front-page', 'events', 'items', 'contact', 'other'])
  );
  if (publicApiRateLimit) {
    api.use(createPublicApiRateLimiter(publicApiRateLimit));
  }
  if (publicApiStrictRateLimit) {
    const strictLimiter = createStrictPublicApiRateLimiter(publicApiStrictRateLimit);
    api.use('/contact', strictLimiter);
    api.use('/events/:id/stats', strictLimiter);
    api.use('/store-items/:id/clicks', strictLimiter);
    api.use('/items/semantic-search', strictLimiter);
    api.use('/items/ludoscopio', strictLimiter);
  }
  api.use(express.json());

  api.use(createHealthRouter());
  api.use(createPublishedRouteRouter(publishedSiteRoot));
  api.use(createContactRouter(database));
  api.use(createEventsRouter(database));
  api.use(createCatalogRouter(database, { embeddingClient, embeddingModel, ludoscopioInterpreter }));
  app.use('/api', api);
  app.use(jsonErrorHandler);

  return app;
}

const jsonErrorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
  if (isJsonParseError(error)) {
    response.locals.apiFailureCode = 'invalid_json';
    response.status(400).json({
      error: {
        message: 'Invalid JSON body'
      }
    });
    return;
  }

  if (isDatabaseUnavailable(error)) {
    response.locals.apiFailureCode = 'database_unavailable';
    response.locals.apiFailureDetails = apiFailureDiagnostics(error, true);
    response.status(503).json({ error: { message: 'Database temporarily unavailable' } });
    return;
  }

  const message = error instanceof Error ? error.message : 'Internal server error';
  const httpError = error as HttpError;
  const status = typeof httpError.status === 'number' ? httpError.status : 500;
  if (status >= 500) response.locals.apiFailureDetails = apiFailureDiagnostics(error);

  response.status(status).json({
    error: {
      message
    }
  });
};

function isJsonParseError(error: unknown): error is HttpError {
  const httpError = error as HttpError;
  return error instanceof SyntaxError && httpError.status === 400 && httpError.type === 'entity.parse.failed';
}
