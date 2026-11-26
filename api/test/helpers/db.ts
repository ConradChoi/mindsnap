import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { applyDb } from '../../src/db/apply.js';

export const TEST_APP_PASSWORD = 'mindsnap-test-app-pw';

function adminBaseUrl(): string {
  const url = process.env.TEST_ADMIN_URL;
  if (!url) throw new Error('TEST_ADMIN_URL is not set (globalSetup did not run)');
  return url;
}

function withDb(url: string, db: string, user?: string, password?: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  if (user) u.username = user;
  if (password) u.password = password;
  return u.toString();
}

export async function setupTestDb(): Promise<{ pool: pg.Pool; adminPool: pg.Pool; adminUrl: string; close(): Promise<void> }> {
  const base = adminBaseUrl();
  const dbName = `mindsnap_test_${randomBytes(6).toString('hex')}`;
  const root = new pg.Client({ connectionString: base });
  await root.connect();
  await root.query(`create database ${dbName}`);
  await root.end();

  const adminUrl = withDb(base, dbName);
  await applyDb(adminUrl, { appPassword: TEST_APP_PASSWORD });
  const adminPool = new pg.Pool({ connectionString: adminUrl, max: 4 });
  const pool = new pg.Pool({ connectionString: withDb(base, dbName, 'mindsnap_app', TEST_APP_PASSWORD), max: 4 });

  return {
    pool,
    adminPool,
    adminUrl,
    async close() {
      await pool.end();
      await adminPool.end();
      const c = new pg.Client({ connectionString: base });
      await c.connect();
      await c.query(`drop database if exists ${dbName} with (force)`);
      await c.end();
    },
  };
}
