import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueTokens } from '../src/auth/tokens.js';
import { withService } from '../src/db/context.js';
import { requireUser } from '../src/http/auth.js';
import { setupTestDb } from './helpers/db.js';
import { makeApp } from './helpers/app.js';

let t: Awaited<ReturnType<typeof setupTestDb>>;
let app: FastifyInstance;
let userId: string;
let now = new Date();
beforeAll(async () => {
  t = await setupTestDb();
  userId = (await t.adminPool.query("insert into auth.users (email) values ('g@example.com') returning id")).rows[0].id;
  app = makeApp({ pool: t.pool, now: () => now });
  app.get('/_me', async (req, reply) => {
    const uid = requireUser(req, reply);
    if (!uid) return reply;
    return { userId: uid };
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await t.close();
});

const unauth = { error: { code: 'unauthenticated' } };

describe('bearer guard', () => {
  it('401 without token', async () => {
    const r = await app.inject({ url: '/_me' });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject(unauth);
  });

  it('401 for malformed or unknown tokens', async () => {
    for (const h of ['Bearer', 'Bearer x', 'Basic abc', 'Bearer ' + 'A'.repeat(43), 'Bearer \'; drop table--']) {
      const r = await app.inject({ url: '/_me', headers: { authorization: h } });
      expect(r.statusCode).toBe(401);
      expect(r.json()).toMatchObject(unauth);
    }
  });

  it('accepts a valid token and rejects it after expiry', async () => {
    const pair = await withService(t.pool, (tx) => issueTokens(tx, userId));
    const ok = await app.inject({ url: '/_me', headers: { authorization: `Bearer ${pair.accessToken}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ userId });
    now = new Date(Date.now() + 3601_000);
    const late = await app.inject({ url: '/_me', headers: { authorization: `Bearer ${pair.accessToken}` } });
    expect(late.statusCode).toBe(401);
  });
});
