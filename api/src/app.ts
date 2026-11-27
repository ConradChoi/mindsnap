import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Config } from './config.js';
import type { HttpsOptions } from './tls.js';
import { registerEmailAuthRoutes } from './auth/email-routes.js';
import type { OAuthProvider, ProviderName } from './auth/oauth/provider.js';
import { registerOAuthRoutes } from './auth/oauth/routes.js';
import { registerAppConfigRoutes } from './app-config.js';
import { registerAccountRoutes } from './account/delete.js';
import { registerActivityRoutes } from './data/activity.js';
import { registerPersonalityRoutes } from './data/personality.js';
import { registerProfileRoutes } from './data/profile.js';
import { onRecordCreated, registerRecordRoutes, type CreatedHook } from './data/records.js';
import { registerSentimentRoutes } from './data/sentiment.js';
import { registerTrashRoutes } from './data/trash.js';
import { registerAuth } from './http/auth.js';
import { registerErrorHandlers } from './http/errors.js';
import type { Mailer } from './mail/mailer.js';
import { registerMediaRoutes } from './storage/routes.js';
import type { Storage } from './storage/storage.js';
import { createKicker, type Kicker } from './sentiment/worker.js';
import type { SentimentAnalyzer } from './sentiment/analyzer.js';
import { loggerOptions, type LogOptions } from './http/logging.js';

export type AppDeps = {
  config: Config;
  pool: pg.Pool;
  logger?: LogOptions;
  now?: () => Date;
  mailer: Mailer;
  storage: Storage;
  analyzer: SentimentAnalyzer;
  resetMinMs?: number;
  providers: Record<ProviderName, OAuthProvider>;
  /** cert/key read by the server at startup (config.tls); tests leave it out */
  https?: HttpsOptions;
};

export function buildApp(deps: AppDeps): FastifyInstance {
  const base = { logger: loggerOptions(deps.logger), bodyLimit: 1_048_576, trustProxy: deps.config.trustProxy };
  // only the server generic differs (https.Server vs http.Server); routes and hooks are the same. Cert renewal needs a restart.
  const app = deps.https ? (Fastify({ ...base, https: deps.https }) as unknown as FastifyInstance) : Fastify(base);
  app.decorate('deps', deps);
  app.decorate('recordCreatedHooks', [] as CreatedHook[]);
  // new records are analyzed right after the response; the scheduler (Task 10) calls the same kick every minute
  const kickSentiment = createKicker(deps.pool, deps.analyzer, app.log);
  app.decorate('kickSentiment', kickSentiment);
  onRecordCreated(app, () => kickSentiment());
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
  registerAccountRoutes(app);
  registerAppConfigRoutes(app);
  app.get('/healthz', async () => ({ ok: true }));
  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    deps: AppDeps;
    kickSentiment: Kicker;
  }
}
