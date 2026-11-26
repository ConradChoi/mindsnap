import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeProvider } from '../src/auth/oauth/provider.js';
import {
  isSameDatabase,
  main,
  migrate,
  S3MediaTarget,
  SupabaseMediaSource,
  type MediaTarget,
  type MigrateOptions,
} from '../scripts/migrate-from-supabase.js';
import { makeApp, testConfig } from './helpers/app.js';
import { setupTestDb } from './helpers/db.js';

type Db = Awaited<ReturnType<typeof setupTestDb>>;

const PASSWORD = 'old-supabase-pw-1';
const SERVICE_KEY = 'eyJ-fake-service-key-never-printed';
const SUPABASE_URL = 'https://fakeproject.supabase.test';
const U = {
  google: '11111111-1111-4111-8111-111111111111',
  apple: '22222222-2222-4222-8222-222222222222',
  email: '33333333-3333-4333-8333-333333333333',
};
const S = {
  withNote: 'a1111111-1111-4111-8111-111111111111',
  audio: 'a2222222-2222-4222-8222-222222222222',
  trashed: 'a3333333-3333-4333-8333-333333333333',
};
const EMAIL = { google: 'g.member@example.com', apple: 'hidden@privaterelay.appleid.com', email: 'mail.member@example.com' };
const GOOGLE_SUB = '108765432109876543210';
const APPLE_SUB = '001234.abcdef0123456789.0123';

const PUBLIC_TABLES = [
  'profiles',
  'snaps',
  'mood_records',
  'remember_today',
  'activity_log',
  'personality_test_results',
  'personality_test_content',
  'sentiment_analysis',
];

const FILES: Record<string, Buffer> = {
  [`${U.google}/${S.withNote}/image.jpg`]: randomBytes(3000),
  [`${U.email}/${S.audio}/audio.m4a`]: randomBytes(5000),
};

let source: { url: string; pool: pg.Pool; close(): Promise<void> };
let hash2a: string;
const targets: Db[] = [];

async function createSource() {
  const base = process.env.TEST_ADMIN_URL!;
  const name = `fake_supabase_${randomBytes(5).toString('hex')}`;
  const root = new pg.Client({ connectionString: base });
  await root.connect();
  await root.query(`create database ${name}`);
  await root.end();
  const u = new URL(base);
  u.pathname = `/${name}`;
  const url = u.toString();
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  await pool.query(readFileSync(new URL('./helpers/fake-supabase.sql', import.meta.url), 'utf8'));
  return {
    url,
    pool,
    async close() {
      await pool.end();
      const c = new pg.Client({ connectionString: base });
      await c.connect();
      await c.query(`drop database if exists ${name} with (force)`);
      await c.end();
    },
  };
}

async function seedSource(db: pg.Pool) {
  const users: [string, string, string, object][] = [
    [U.google, EMAIL.google, '', { full_name: '구글 회원', avatar_url: 'https://lh3.example/a.png', email: EMAIL.google, display_name: '구글닉' }],
    [U.apple, EMAIL.apple, '', { email: EMAIL.apple }],
    [U.email, EMAIL.email, hash2a, { display_name: '메일닉' }],
  ];
  for (const [id, email, hash, meta] of users) {
    await db.query(
      `insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                               created_at, updated_at, last_sign_in_at)
       values ('00000000-0000-0000-0000-000000000000', $1, 'authenticated', 'authenticated', $2, $3, '2026-09-08T01:02:03.456789Z',
               '{"provider":"x"}', $4, '2026-09-08T01:02:03.123456Z', '2026-10-16T09:00:00Z', '2026-10-16T09:00:00Z')`,
      [id, email, hash, JSON.stringify(meta)],
    );
  }
  await db.query(
    `insert into auth.identities (provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at) values
       ($1, $2, $3, 'google', '2026-10-16T09:00:00Z', '2026-09-08T01:02:03Z', now()),
       ($4, $5, $6, 'apple', null, '2026-09-09T01:02:03Z', now()),
       ($7, $9, $8, 'email', '2026-10-01T00:00:00Z', '2026-09-10T01:02:03Z', now())`,
    [
      GOOGLE_SUB,
      U.google,
      JSON.stringify({ sub: GOOGLE_SUB, email: EMAIL.google }),
      APPLE_SUB,
      U.apple,
      JSON.stringify({ sub: APPLE_SUB, email: EMAIL.apple }),
      U.email,
      JSON.stringify({ sub: U.email, email: EMAIL.email }),
      U.email,
    ],
  );
  await db.query(`
    update public.profiles set display_name = '구글닉', last_nickname_change = '2026-10-01T00:00:00Z' where id = '${U.google}';
    update public.profiles set sentiment_analysis_enabled = false where id = '${U.apple}';
    insert into public.snaps (id, user_id, title, note, image_path, audio_path, tags, captured_at, created_at, updated_at, deleted_at) values
      ('${S.withNote}', '${U.google}', '첫 스냅', '오늘은 "좋은" 날, 쉼표\\n줄바꿈', '${U.google}/${S.withNote}/image.jpg', null, '{가족,"공원, 산책"}',
       '2026-10-01T10:00:00.5Z', '2026-10-01T10:00:00.5Z', '2026-10-02T10:00:00Z', null),
      ('${S.audio}', '${U.email}', '음성', null, null, '${U.email}/${S.audio}/audio.m4a', '{}', now(), now(), now(), null),
      ('${S.trashed}', '${U.apple}', '지운 스냅', '휴지통 메모', null, null, '{}', now(), now(), now(), now() - interval '2 days');
    insert into public.mood_records (user_id, mood_level, note, activities) values
      ('${U.google}', 4, '기분 좋음', '{운동,독서}'), ('${U.email}', 2, null, '{}');
    insert into public.remember_today (user_id, mood_level, memorable_event, reason, cause, improvement, action, summary, selected_date, with_notification)
      values ('${U.google}', 5, '산책', '날씨', '햇빛', '더 자주', '걷기', '좋은 하루', '2026-10-03T00:00:00Z', true);
    insert into public.activity_log (user_id, action, category, details, user_agent, session_id) values
      ('${U.google}', 'snap_create', 'snap', '{"n": 1, "big": 12345678901234567890.123}', 'UA/1.0', 'sess-1'),
      ('${U.email}', 'login', 'auth', '{}', null, null);
    insert into public.personality_test_results (user_id, test_type, input, result_key) values
      ('${U.google}', 'shape', '{"answers":[1,2,3]}', 'circle'), ('${U.apple}', 'enneagram', '{}', 'type4');
    insert into public.personality_test_content (test_type, content_key, content) values
      ('shape', 'circle', '{"title":"원"}'), ('shape', 'Square', '{"title":"사각"}'), ('enneagram', 'type4', '{"title":"4번"}');
    insert into public.sentiment_analysis (user_id, source_table, source_id, status, sentiment_score, sentiment_magnitude, entities)
      values ('${U.google}', 'mood_record', gen_random_uuid(), 'completed', 0.8, 1.2345678, '[{"name":"공원","type":"LOCATION","salience":0.71}]');
  `);
  for (const [key, buf] of Object.entries(FILES)) {
    await db.query(`insert into storage.objects (bucket_id, name, metadata) values ('media', $1, $2)`, [key, JSON.stringify({ size: buf.length, mimetype: 'x' })]);
  }
  await db.query(`insert into storage.objects (bucket_id, name, metadata) values ('other', 'x/y', '{"size": 99}')`);
}

beforeAll(async () => {
  hash2a = (await bcrypt.hash(PASSWORD, 10)).replace(/^\$2b\$/, '$2a$');
  source = await createSource();
  await seedSource(source.pool);
}, 60_000);

afterAll(async () => {
  for (const t of targets) await t.close();
  await source?.close();
});

async function newTarget(): Promise<Db> {
  const t = await setupTestDb();
  targets.push(t);
  return t;
}

async function run(target: Db, extra: Partial<MigrateOptions> = {}) {
  const lines: string[] = [];
  const code = await migrate({ sourceUrl: source.url, targetUrl: target.adminUrl, log: (l) => lines.push(l), batchSize: 2, ...extra });
  return { code, lines };
}

const n = async (pool: pg.Pool, sql: string) => Number((await pool.query(sql)).rows[0].n);
const dump = async (pool: pg.Pool, sql: string) => JSON.stringify((await pool.query(sql)).rows);
const ORDER: Record<string, string> = { personality_test_content: 'test_type, content_key' };
const columnsOf = async (pool: pg.Pool, table: string) =>
  (
    await pool.query<{ c: string }>(
      `select column_name as c from information_schema.columns where table_schema = 'public' and table_name = $1 order by ordinal_position`,
      [table],
    )
  ).rows.map((r) => r.c);

function expectNoSecrets(lines: string[]) {
  const out = lines.join('\n');
  expect(out).not.toContain('@');
  expect(out).not.toContain(hash2a);
  expect(out).not.toContain('postgres:');
  expect(out).not.toContain(SERVICE_KEY);
  expect(out).not.toContain('supabase.test');
  for (const word of ['구글닉', '오늘은', GOOGLE_SUB, APPLE_SUB]) expect(out).not.toContain(word);
}

describe('migrate', () => {
  it('copies every table with matching counts, checksums and member ids, and prints no data', async () => {
    const target = await newTarget();
    const { code, lines } = await run(target);
    expect(code, lines.join('\n')).toBe(0);
    expect(lines).toContain('migration done');
    expect(lines.some((l) => l.includes('MISMATCH'))).toBe(false);
    expect(lines).toContain('auth.users: source=3 target=3');
    expect(lines).toContain('auth.identities: source=3 target=3');
    expect(lines).toContain('auth.users ids: match');
    expect(lines).toContain('auth.identities ids: match');
    for (const t of PUBLIC_TABLES) expect(lines).toContain(`checksum ${t}: match`);
    expect(lines).toContain('profiles=3 auth.users=3');
    expect(lines).toContain('password hashes: bcrypt=1 empty=2 other=0');

    expect(await dump(target.adminPool, 'select id from auth.users order by id')).toBe(await dump(source.pool, 'select id from auth.users order by id'));
    // every public table is identical row for row (target-only claimed_at is left null)
    for (const t of PUBLIC_TABLES) {
      const cols = (await columnsOf(source.pool, t)).map((c) => `"${c}"`).join(', ');
      const order = ORDER[t] ?? 'id';
      expect(await dump(target.adminPool, `select ${cols} from public.${t} order by ${order}`), t).toBe(
        await dump(source.pool, `select ${cols} from public.${t} order by ${order}`),
      );
    }
    expect(await n(target.adminPool, 'select count(*) as n from public.sentiment_analysis where claimed_at is not null')).toBe(0);

    const users = await target.adminPool.query('select id, email, encrypted_password, email_confirmed_at, raw_user_meta_data from auth.users order by id');
    expect(users.rows.map((r) => [r.id, r.email, r.encrypted_password, r.raw_user_meta_data])).toEqual([
      [U.google, EMAIL.google, null, { display_name: '구글닉' }],
      [U.apple, EMAIL.apple, null, {}],
      [U.email, EMAIL.email, hash2a, { display_name: '메일닉' }],
    ]);
    expect(users.rows[0].email_confirmed_at.toISOString()).toBe('2026-09-08T01:02:03.456Z');
    const ids = await target.adminPool.query('select provider, provider_id, user_id, email from auth.identities order by provider');
    expect(ids.rows).toEqual([
      { provider: 'apple', provider_id: APPLE_SUB, user_id: U.apple, email: EMAIL.apple },
      { provider: 'email', provider_id: U.email, user_id: U.email, email: EMAIL.email },
      { provider: 'google', provider_id: GOOGLE_SUB, user_id: U.google, email: EMAIL.google },
    ]);
    expectNoSecrets(lines);
  });

  it('does not let the profile or sentiment triggers add rows during the copy', async () => {
    const target = await newTarget();
    const { code, lines } = await run(target);
    expect(code, lines.join('\n')).toBe(0);
    // the source has 2 snaps + 1 mood + 1 remember_today with text but only 1 sentiment row; the trigger would add 4
    expect(await n(target.adminPool, 'select count(*) as n from public.sentiment_analysis')).toBe(1);
    expect(lines).toContain('sentiment_analysis rows added during copy: 0');
    expect(await n(target.adminPool, 'select count(*) as n from public.profiles')).toBe(3);
    const p = await target.adminPool.query('select id, display_name, sentiment_analysis_enabled from public.profiles order by id');
    expect(p.rows).toEqual([
      { id: U.google, display_name: '구글닉', sentiment_analysis_enabled: true },
      { id: U.apple, display_name: null, sentiment_analysis_enabled: false },
      { id: U.email, display_name: null, sentiment_analysis_enabled: true },
    ]);
  });

  it('the email member logs in with the old Supabase password', async () => {
    const target = await newTarget();
    expect((await run(target)).code).toBe(0);
    const app = makeApp({ pool: target.pool });
    await app.ready();
    try {
      const r = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: EMAIL.email, password: PASSWORD } });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().user).toMatchObject({ id: U.email, providers: ['email'], displayName: null });
      const bad = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: EMAIL.google, password: PASSWORD } });
      expect(bad.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('a Google login with the same provider id lands on the same member id (no new account)', async () => {
    const target = await newTarget();
    expect((await run(target)).code).toBe(0);
    const google = new FakeProvider('google');
    const apple = new FakeProvider('apple');
    google.register('g-code', { providerId: GOOGLE_SUB, email: EMAIL.google, emailVerified: true });
    apple.register('a-code', { providerId: APPLE_SUB, email: null, emailVerified: false });
    const app: FastifyInstance = makeApp({ pool: target.pool, providers: { google, apple }, config: testConfig({ apiOrigin: 'https://api.test' }) });
    await app.ready();
    try {
      for (const [provider, code, id] of [
        ['google', 'g-code', U.google],
        ['apple', 'a-code', U.apple],
      ] as const) {
        const verifier = randomBytes(32).toString('base64url');
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        const s = await app.inject({ method: 'GET', url: `/v1/auth/oauth/${provider}/start?client=web&code_challenge=${challenge}` });
        expect(s.statusCode).toBe(302);
        const state = new URL(s.headers.location as string).searchParams.get('state')!;
        const cb =
          provider === 'apple'
            ? await app.inject({
                method: 'POST',
                url: '/v1/auth/oauth/apple/callback',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                payload: new URLSearchParams({ state, code }).toString(),
              })
            : await app.inject({ method: 'GET', url: `/v1/auth/oauth/google/callback?state=${state}&code=${code}` });
        expect(cb.statusCode).toBe(302);
        const appCode = new URL(cb.headers.location as string).searchParams.get('code');
        expect(appCode, cb.headers.location as string).toBeTruthy();
        const tok = await app.inject({ method: 'POST', url: '/v1/auth/token', payload: { code: appCode, codeVerifier: verifier } });
        expect(tok.statusCode, tok.body).toBe(200);
        expect(tok.json().user.id).toBe(id);
      }
      expect(await n(target.adminPool, 'select count(*) as n from auth.users')).toBe(3);
      expect(await n(target.adminPool, 'select count(*) as n from auth.identities')).toBe(3);
    } finally {
      await app.close();
    }
  });

  it('refuses a target that is not empty and changes nothing', async () => {
    const target = await newTarget();
    await target.adminPool.query(`insert into auth.users (id, email) values ('44444444-4444-4444-8444-444444444444', 'x@example.com')`);
    const { code, lines } = await run(target);
    expect(code).toBe(1);
    expect(lines).toContain('refused: target is not empty (auth.users, profiles)');
    expect(await n(target.adminPool, 'select count(*) as n from auth.users')).toBe(1);
    expect(await n(target.adminPool, 'select count(*) as n from public.snaps')).toBe(0);

    const other = await newTarget();
    await other.adminPool.query(`insert into public.personality_test_content (test_type, content_key, content) values ('shape', 'k', '{}')`);
    const r2 = await run(other);
    expect(r2.code).toBe(1);
    expect(r2.lines).toContain('refused: target is not empty (personality_test_content)');
  });

  it('rolls back everything when one copied row differs (checksum mismatch), printing only table names and numbers', async () => {
    const target = await newTarget();
    const { code, lines } = await run(target, {
      afterCopy: async (dst) => {
        await dst.query(`update public.snaps set title = '변조' where id = $1`, [S.audio]);
      },
    });
    expect(code).toBe(1);
    expect(lines).toContain('checksum snaps: MISMATCH');
    expect(lines).toContain('checksum mood_records: match');
    expect(lines).toContain('verification failed: 1 mismatches');
    expect(lines).toContain('target rolled back');
    expect(lines.some((l) => l.includes('변조'))).toBe(false);
    for (const t of ['auth.users', 'auth.identities', ...PUBLIC_TABLES.map((x) => `public.${x}`)]) {
      expect(await n(target.adminPool, `select count(*) as n from ${t}`), t).toBe(0);
    }
    expectNoSecrets(lines);
  });

  it('a count mismatch also rolls back', async () => {
    const target = await newTarget();
    const { code, lines } = await run(target, {
      afterCopy: async (dst) => {
        await dst.query(`delete from public.mood_records where note is null`);
      },
    });
    expect(code).toBe(1);
    expect(lines).toContain('mood_records: source=2 target=1 MISMATCH');
    expect(await n(target.adminPool, 'select count(*) as n from auth.users')).toBe(0);
  });

  it('refuses when source and target are the same database, before connecting', async () => {
    const lines: string[] = [];
    expect(await migrate({ sourceUrl: source.url, targetUrl: source.url, log: (l) => lines.push(l) })).toBe(1);
    expect(lines).toEqual(['refused: source and target are the same database']);
    expect(isSameDatabase('postgres://a:b@localhost:5432/x', 'postgresql://c@127.0.0.1/x?sslmode=disable')).toBe(true);
    expect(isSameDatabase('postgres://a@db.example.com/mindsnap', 'postgres://a@db.example.com/mindsnap_staging')).toBe(false);
  });
});

// Supabase Storage stand-in: POST /storage/v1/object/list/media (one folder level per call) and GET object
function fakeStorage(files: Record<string, Buffer>, opts: { failDownloads?: number; short?: string } = {}) {
  const calls: { url: string; auth: string | null; apikey: string | null }[] = [];
  let failures = opts.failDownloads ?? 0;
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const h = new Headers(init?.headers);
    calls.push({ url: url.toString(), auth: h.get('authorization'), apikey: h.get('apikey') });
    if (h.get('apikey') !== SERVICE_KEY) return new Response('{}', { status: 401 });
    if (init?.method === 'POST' && url.pathname === '/storage/v1/object/list/media') {
      const body = JSON.parse(String(init.body)) as { prefix: string; limit: number; offset: number };
      const children = new Map<string, { size: number | null; type: string }>();
      for (const [key, buf] of Object.entries(files)) {
        if (!key.startsWith(body.prefix)) continue;
        const rest = key.slice(body.prefix.length);
        const [head, ...tail] = rest.split('/');
        children.set(head!, tail.length ? { size: null, type: '' } : { size: buf.length, type: key.endsWith('.jpg') ? 'image/jpeg' : 'audio/mp4' });
      }
      const all = [...children.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
      const page = all.slice(body.offset, body.offset + body.limit).map(([name, v]) =>
        v.size === null ? { name, id: null, metadata: null } : { name, id: randomBytes(8).toString('hex'), metadata: { size: v.size, mimetype: v.type } },
      );
      return new Response(JSON.stringify(page), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const prefix = '/storage/v1/object/media/';
    if ((!init?.method || init.method === 'GET') && url.pathname.startsWith(prefix)) {
      if (failures > 0) {
        failures--;
        return new Response('busy', { status: 503 });
      }
      const key = url.pathname.slice(prefix.length);
      const buf = files[key];
      if (!buf) return new Response('{}', { status: 404 });
      const body = key === opts.short ? buf.subarray(1) : buf;
      return new Response(body, { status: 200, headers: { 'content-type': key.endsWith('.jpg') ? 'image/jpeg' : 'audio/mp4' } });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

class FakeBucket implements MediaTarget {
  objects = new Map<string, { body: Buffer; contentType: string }>();
  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    this.objects.set(key, { body: Buffer.from(body), contentType });
  }
  async size(key: string): Promise<number | null> {
    return this.objects.get(key)?.body.length ?? null;
  }
}

describe('migrate --media', () => {
  const files = FILES;

  it('copies every object in the media bucket under the same key and checks count and bytes', async () => {
    const target = await newTarget();
    const { fetchImpl, calls } = fakeStorage(files, { failDownloads: 1 });
    const bucket = new FakeBucket();
    const media = { source: new SupabaseMediaSource(SUPABASE_URL, SERVICE_KEY, { fetchImpl, retryDelayMs: 0, pageSize: 1 }), target: bucket };
    const { code, lines } = await run(target, { media });
    expect(code, lines.join('\n')).toBe(0);
    expect(lines).toContain('media: source=2 objects 8000 bytes, uploaded=2 objects 8000 bytes, target=2 objects 8000 bytes');
    expect(lines).toContain('media catalog: 2 objects 8000 bytes, listed: 2 objects 8000 bytes');
    expect(lines).toContain('media referenced by snaps: 2, missing in bucket: 0');
    for (const [k, v] of Object.entries(files)) expect(bucket.objects.get(k)?.body.equals(v)).toBe(true);
    expect(bucket.objects.get(`${U.google}/${S.withNote}/image.jpg`)?.contentType).toBe('image/jpeg');
    expect(calls.every((c) => c.apikey === SERVICE_KEY && c.auth === `Bearer ${SERVICE_KEY}`)).toBe(true);
    expect(await n(target.adminPool, 'select count(*) as n from public.snaps')).toBe(3);
    expectNoSecrets(lines);
  });

  it('a byte mismatch rolls the database back', async () => {
    const target = await newTarget();
    const short = `${U.email}/${S.audio}/audio.m4a`;
    const { fetchImpl } = fakeStorage(files, { short });
    const media = { source: new SupabaseMediaSource(SUPABASE_URL, SERVICE_KEY, { fetchImpl, retryDelayMs: 0 }), target: new FakeBucket() };
    const { code, lines } = await run(target, { media });
    expect(code).toBe(1);
    expect(lines).toContain('media size mismatch: 1 objects');
    expect(lines).toContain('target rolled back');
    expect(await n(target.adminPool, 'select count(*) as n from auth.users')).toBe(0);
    expectNoSecrets(lines);
  });

  it('refuses to fetch anything when a bucket key is not <uuid>/<uuid>/<image|audio>.<ext>', async () => {
    const target = await newTarget();
    const { fetchImpl, calls } = fakeStorage({ ...files, [`${U.google}/../../etc/image.jpg`]: randomBytes(10), [`${U.google}/.emptyFolderPlaceholder`]: randomBytes(0) });
    const media = { source: new SupabaseMediaSource(SUPABASE_URL, SERVICE_KEY, { fetchImpl, retryDelayMs: 0 }), target: new FakeBucket() };
    const { code, lines } = await run(target, { media });
    expect(code).toBe(1);
    expect(lines).toContain('media refused: 2 object keys are not <uuid>/<uuid>/<image|audio>.<ext>');
    expect(calls.some((c) => !c.url.includes('/object/list/'))).toBe(false);
    expect(await n(target.adminPool, 'select count(*) as n from auth.users')).toBe(0);
  });

  it('S3MediaTarget sends PutObject with the same key and reads the size back with HeadObject', async () => {
    const sent: { name: string; input: Record<string, unknown> }[] = [];
    const client = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        sent.push({ name: cmd.constructor.name, input: cmd.input });
        if (cmd.constructor.name === 'HeadObjectCommand') {
          if (cmd.input.Key === 'missing') throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
          return { ContentLength: 7 };
        }
        return {};
      },
    };
    const t = new S3MediaTarget('bucket-x', 'ap-northeast-2', client as never);
    await t.put('a/b/image.jpg', Buffer.from('1234567'), 'image/jpeg');
    expect(await t.size('a/b/image.jpg')).toBe(7);
    expect(await t.size('missing')).toBeNull();
    expect(sent[0]).toMatchObject({ name: 'PutObjectCommand', input: { Bucket: 'bucket-x', Key: 'a/b/image.jpg', ContentType: 'image/jpeg', ContentLength: 7 } });
  });
});

describe('main', () => {
  it('reads URLs from the named env vars and never prints their values', async () => {
    const errs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => errs.push(a.join(' '));
    try {
      process.env.MIG_TEST_SRC = 'postgres://secret-user:secret-pw@db.example.com/x';
      delete process.env.MIG_TEST_EMPTY;
      expect(await main(['--source', 'MIG_TEST_SRC', '--target', 'MIG_TEST_EMPTY'])).toBe(1);
      expect(await main(['--source', 'MIG_TEST_SRC'])).toBe(1);
      expect(await main(['--bogus'])).toBe(1);
    } finally {
      console.error = orig;
      delete process.env.MIG_TEST_SRC;
    }
    expect(errs).toEqual([
      'env var MIG_TEST_EMPTY (target) is empty',
      '--target <env var name> is required',
      'usage: migrate-from-supabase --source <ENV_NAME> --target <ENV_NAME> [--media] [--supabase-url <ENV_NAME>] [--service-key <ENV_NAME>] [--s3-bucket <ENV_NAME>]',
    ]);
    expect(errs.join('\n')).not.toContain('secret');
  });
});
