import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp, type AppDeps } from '../../src/app.js';
import { FakeProvider } from '../../src/auth/oauth/provider.js';
import { MemoryMailer } from '../../src/mail/mailer.js';
import { MemoryStorage } from '../../src/storage/storage.js';
import { FakeAnalyzer } from '../../src/sentiment/analyzer.js';
import { loadConfig, type Config } from '../../src/config.js';

export function testConfig(overrides: Partial<Config> = {}): Config {
  return { ...loadConfig({ NODE_ENV: 'test', MINDSNAP_DATABASE_URL: 'postgres://unused@localhost/unused' }), ...overrides };
}

// Later tasks add their own deps (storage, analyzer, ...) with test defaults here.
export function makeApp(overrides: Partial<AppDeps> & { pool?: pg.Pool } = {}): FastifyInstance {
  const deps: AppDeps = {
    config: testConfig(),
    pool: overrides.pool ?? (undefined as unknown as pg.Pool),
    mailer: new MemoryMailer(),
    storage: new MemoryStorage(),
    analyzer: new FakeAnalyzer(),
    providers: { google: new FakeProvider('google'), apple: new FakeProvider('apple') },
    ...overrides,
  };
  return buildApp(deps);
}
