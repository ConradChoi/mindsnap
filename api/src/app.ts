import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Config } from './config.js';
import { registerEmailAuthRoutes } from './auth/email-routes.js';
import type { OAuthProvider, ProviderName } from './auth/oauth/provider.js';
import { registerOAuthRoutes } from './auth/oauth/routes.js';
import { registerActivityRoutes } from './data/activity.js';
import { registerPersonalityRoutes } from './data/personality.js';
import { registerProfileRoutes } from './data/profile.js';
import { registerRecordRoutes } from './data/records.js';
import { registerSentimentRoutes } from './data/sentiment.js';
import { registerTrashRoutes } from './data/trash.js';
import { registerAuth } from './http/auth.js';
import { registerErrorHandlers } from './http/errors.js';
import type { Mailer } from './mail/mailer.js';
import { registerMediaRoutes } from './storage/routes.js';
import type { Storage } from './storage/storage.js';
import { loggerOptions, type LogOptions } from './http/logging.js';

// Later tasks extend this with their own dependencies (storage, analyzer, ...).
export type AppDeps = {
  config: Config;
  pool: pg.Pool;
  logger?: LogOptions;
  now?: () => Date;
  mailer: Mailer;
  storage: Storage;
  resetMinMs?: number;
  providers: Record<ProviderName, OAuthProvider>;
};

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: loggerOptions(deps.logger), bodyLimit: 1_048_576 });
  app.decorate('deps', deps);
  registerErrorHandlers(app);
  registerAuth(app);
  // browser and native webviews call this API directly: only listed origins get CORS headers
  app.register(cors, {
    origin: deps.config.allowedOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['authorization', 'content-type'],
    maxAge: 600,
  });
  registerEmailAuthRoutes(app);
  registerOAuthRoutes(app);
  registerProfileRoutes(app);
  registerRecordRoutes(app);
  registerTrashRoutes(app);
  registerPersonalityRoutes(app);
  registerActivityRoutes(app);
  registerSentimentRoutes(app);
  registerMediaRoutes(app);
  app.get('/healthz', async () => ({ ok: true }));
  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    deps: AppDeps;
  }
}
