// Production Supabase -> new mindsnap DB, run once at cutover. Output is table names and numbers only:
// never row contents, emails, password hashes, keys or connection strings.
// Run: npm run migrate:supabase -- --source <ENV_NAME> --target <ENV_NAME> [--media]
//   --source: env var holding the Supabase DB URL (read only, one REPEATABLE READ snapshot)
//   --target: env var holding the target ADMIN URL (needs session_replication_role; inserts run as mindsnap_service)
//   --media: also copy Supabase Storage bucket `media` to S3 (env var names: --supabase-url, --service-key, --s3-bucket)
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { HeadObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';
import { createS3Client } from '../src/storage/s3.js';

export class MigrationFailure extends Error {}

type TableSpec = { name: string; columns: string[]; order: string[] };

// Supabase public schema (supabase/migrations 0001,0003-0005) in FK order. Copy and checksum use exactly these
// columns in this order on both sides, so a target-only column (sentiment_analysis.claimed_at) is never compared.
export const PUBLIC_TABLES: TableSpec[] = [
  { name: 'profiles', columns: ['id', 'display_name', 'last_nickname_change', 'created_at', 'updated_at', 'sentiment_analysis_enabled'], order: ['id'] },
  {
    name: 'snaps',
    columns: ['id', 'user_id', 'title', 'note', 'image_path', 'audio_path', 'tags', 'captured_at', 'created_at', 'updated_at', 'deleted_at'],
    order: ['id'],
  },
  { name: 'mood_records', columns: ['id', 'user_id', 'mood_level', 'note', 'activities', 'created_at', 'deleted_at'], order: ['id'] },
  {
    name: 'remember_today',
    columns: [
      'id',
      'user_id',
      'mood_level',
      'memorable_event',
      'reason',
      'cause',
      'improvement',
      'action',
      'summary',
      'selected_date',
      'with_notification',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
    order: ['id'],
  },
  { name: 'activity_log', columns: ['id', 'user_id', 'action', 'category', 'details', 'user_agent', 'session_id', 'created_at'], order: ['id'] },
  { name: 'personality_test_results', columns: ['id', 'user_id', 'test_type', 'input', 'result_key', 'created_at', 'deleted_at'], order: ['id'] },
  // no id column: ordered by the primary key, byte order so the source and target collations cannot disagree
  { name: 'personality_test_content', columns: ['test_type', 'content_key', 'content', 'updated_at'], order: ['test_type collate "C"', 'content_key collate "C"'] },
  {
    name: 'sentiment_analysis',
    columns: [
      'id',
      'user_id',
      'source_table',
      'source_id',
      'status',
      'sentiment_score',
      'sentiment_magnitude',
      'entities',
      'error_message',
      'created_at',
      'updated_at',
    ],
    order: ['id'],
  },
];
// columns that exist only in the new schema; left at their default (null)
const TARGET_ONLY_COLUMNS: Record<string, string[]> = { sentiment_analysis: ['claimed_at'] };

const PROVIDERS = ['google', 'apple', 'email'];
const AUTH_USER_COLUMNS = ['id', 'email', 'encrypted_password', 'email_confirmed_at', 'raw_user_meta_data', 'created_at', 'updated_at'];
// only display_name is kept from the metadata (Google's name/avatar/email copies are not carried over)
const AUTH_USER_SELECT = `select id,
    nullif(email, '')::text as email,
    nullif(encrypted_password, '')::text as encrypted_password,
    email_confirmed_at,
    case when jsonb_typeof(raw_user_meta_data -> 'display_name') = 'string'
         then jsonb_build_object('display_name', raw_user_meta_data -> 'display_name') else '{}'::jsonb end as raw_user_meta_data,
    coalesce(created_at, now()) as created_at,
    coalesce(updated_at, created_at, now()) as updated_at
  from auth.users`;
const IDENTITY_COLUMNS = ['provider', 'provider_id', 'user_id', 'email', 'created_at', 'last_sign_in_at'];
const IDENTITY_FILTER = `provider in (${PROVIDERS.map((p) => `'${p}'`).join(', ')})`;
// Supabase keeps the provider's subject in provider_id (email users: their user id), the same lookup key the API uses
const IDENTITY_SELECT = `select provider, provider_id, user_id, nullif(email, '') as email, coalesce(created_at, now()) as created_at, last_sign_in_at
  from auth.identities where ${IDENTITY_FILTER}`;
const IDENTITY_ORDER = ['provider collate "C"', 'provider_id collate "C"'];

// API media key layout (api/src/storage/routes.ts): <userId>/<snapId>/<image|audio>.<ext>
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const MEDIA_KEY_RE = new RegExp(`^${UUID}/${UUID}/(image|audio)\\.[a-z0-9]{1,10}$`);
export const isMediaKey = (key: string) => MEDIA_KEY_RE.test(key);

const STATEMENT_TIMEOUT = '120s';
const IDLE_TIMEOUT = '30min';

export type MediaObject = { key: string; size: number; contentType: string | null };
export interface MediaSource {
  list(): Promise<MediaObject[]>;
  /** null when the object is gone */
  download(key: string): Promise<{ body: Buffer; contentType: string } | null>;
}
export interface MediaTarget {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** stored size in bytes, null when missing */
  size(key: string): Promise<number | null>;
}

export type MigrateOptions = {
  sourceUrl: string;
  targetUrl: string;
  media?: { source: MediaSource; target: MediaTarget };
  log?: (line: string) => void;
  batchSize?: number;
  /** test hook: runs on the target transaction after the copy, before verification */
  afterCopy?: (target: pg.ClientBase) => Promise<void>;
};

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;
const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function dbIdentity(url: string): string {
  try {
    const u = new URL(url);
    const host = decodeURIComponent(u.hostname || u.searchParams.get('host') || 'localhost').toLowerCase();
    const db = decodeURIComponent(u.pathname.replace(/^\//, '')) || decodeURIComponent(u.username);
    return [LOCAL.has(host) ? 'localhost' : host, u.port || '5432', db].join('|');
  } catch {
    return url;
  }
}

export function isSameDatabase(a: string, b: string): boolean {
  return dbIdentity(a) === dbIdentity(b);
}

// identical text output on both connections: checksums hash row text, and real values must round-trip exactly
async function sessionSettings(db: pg.ClientBase): Promise<void> {
  await db.query(`set local statement_timeout = '${STATEMENT_TIMEOUT}'`);
  await db.query(`set local idle_in_transaction_session_timeout = '${IDLE_TIMEOUT}'`);
  await db.query(`set local timezone = 'UTC'`);
  await db.query(`set local datestyle = 'ISO, YMD'`);
  await db.query('set local extra_float_digits = 1');
  // a policy that would hide rows becomes an error instead of an undercount
  await db.query('set local row_security = off');
}

async function columnsOf(db: pg.ClientBase, schema: string, table: string): Promise<string[]> {
  const r = await db.query<{ c: string }>(
    `select a.attname::text as c from pg_attribute a
      where a.attrelid = to_regclass($1) and a.attnum > 0 and not a.attisdropped order by a.attnum`,
    [`${q(schema)}.${q(table)}`],
  );
  return r.rows.map((x) => x.c);
}

async function copyRows(
  src: pg.ClientBase,
  dst: pg.ClientBase,
  select: string,
  order: string[],
  target: string,
  columns: string[],
  batchSize: number,
): Promise<number> {
  const cols = columns.map(q).join(', ');
  let copied = 0;
  for (let offset = 0; ; offset += batchSize) {
    // json as text: pg would otherwise parse it into JS numbers and lose numeric precision
    const r = await src.query<{ rows: string | null; n: number }>(
      `select json_agg(t)::text as rows, count(*)::int as n from (${select} order by ${order.join(', ')} limit ${batchSize} offset ${offset}) t`,
    );
    const { rows, n } = r.rows[0]!;
    if (!rows || n === 0) break;
    await dst.query(`insert into ${target} (${cols}) select ${cols} from json_populate_recordset(null::${target}, $1::json)`, [rows]);
    copied += n;
    if (n < batchSize) break;
  }
  return copied;
}

async function countOf(db: pg.ClientBase, from: string): Promise<number> {
  return (await db.query<{ n: number }>(`select count(*)::int as n from ${from}`)).rows[0]!.n;
}

// md5 over the row text of `select <columns>` in a fixed order
async function checksum(db: pg.ClientBase, columns: string[], from: string, order: string[]): Promise<string | null> {
  const r = await db.query<{ h: string | null }>(
    `select md5(string_agg(t::text, '' order by ${order.map((o) => `t.${o}`).join(', ')})) as h from (select ${columns.map(q).join(', ')} from ${from}) t`,
  );
  return r.rows[0]!.h;
}

type ForeignKey = { name: string; childSchema: string; child: string; childCols: string[]; parentSchema: string; parent: string; parentCols: string[] };

async function readForeignKeys(db: pg.ClientBase): Promise<ForeignKey[]> {
  const r = await db.query<ForeignKey>(
    `select con.conname::text as name, cn.nspname::text as "childSchema", cc.relname::text as child,
            pn.nspname::text as "parentSchema", pc.relname::text as parent,
            (select array_agg(a.attname::text order by k.ord) from unnest(con.conkey) with ordinality k(attnum, ord)
               join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum) as "childCols",
            (select array_agg(a.attname::text order by k.ord) from unnest(con.confkey) with ordinality k(attnum, ord)
               join pg_attribute a on a.attrelid = con.confrelid and a.attnum = k.attnum) as "parentCols"
       from pg_constraint con
       join pg_class cc on cc.oid = con.conrelid
       join pg_namespace cn on cn.oid = cc.relnamespace
       join pg_class pc on pc.oid = con.confrelid
       join pg_namespace pn on pn.oid = pc.relnamespace
      where con.contype = 'f' and cn.nspname in ('public', 'auth')
      order by cn.nspname, cc.relname, con.conname`,
  );
  return r.rows;
}

// session_replication_role = replica also switches off FK triggers, so orphans are checked by hand
async function orphanCount(dst: pg.ClientBase, fk: ForeignKey): Promise<number> {
  const notNull = fk.childCols.map((c) => `c.${q(c)} is not null`).join(' and ');
  const match = fk.childCols.map((c, i) => `p.${q(fk.parentCols[i]!)} = c.${q(c)}`).join(' and ');
  const r = await dst.query<{ n: number }>(
    `select count(*)::int as n from ${q(fk.childSchema)}.${q(fk.child)} c
      where ${notNull} and not exists (select 1 from ${q(fk.parentSchema)}.${q(fk.parent)} p where ${match})`,
  );
  return r.rows[0]!.n;
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join(',') === [...b].sort().join(',');

export async function migrate(opts: MigrateOptions): Promise<number> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const batchSize = opts.batchSize ?? 500;
  if (isSameDatabase(opts.sourceUrl, opts.targetUrl)) {
    log('refused: source and target are the same database');
    return 1;
  }
  const src = new pg.Client({ connectionString: opts.sourceUrl });
  const dst = new pg.Client({ connectionString: opts.targetUrl });
  // an idle connection drop is emitted as 'error'; without a listener Node crashes. The next query then fails normally.
  const lost: string[] = [];
  src.on('error', () => lost.push('source'));
  dst.on('error', () => lost.push('target'));
  let step = 'connect';
  let target: 'none' | 'open' | 'committing' | 'committed' = 'none';
  try {
    await src.connect();
    await dst.connect();
    step = 'begin';
    await src.query('begin isolation level repeatable read read only');
    await sessionSettings(src);
    await dst.query('begin');
    target = 'open';
    // replica: on_auth_user_created and the *_notify_sentiment triggers do not fire, so no row is invented.
    // Superuser-only setting, so it is set on the admin connection before switching to the owner role (it stays in effect).
    await dst.query('set local session_replication_role = replica');
    // rows are written exactly as the API would write them, with the owner role's privileges
    await dst.query('set local role mindsnap_service');
    await sessionSettings(dst);
    await dst.query(`set local lock_timeout = '10s'`);
    const mode = await dst.query<{ r: string; u: string }>(`select current_setting('session_replication_role') as r, current_user::text as u`);
    if (mode.rows[0]!.r !== 'replica' || mode.rows[0]!.u !== 'mindsnap_service') throw new MigrationFailure('target session is not replica / mindsnap_service');

    step = 'catalog';
    const migrated = await dst.query<{ ok: boolean }>(`select to_regclass('auth.users') is not null and to_regclass('auth.identities') is not null as ok`);
    if (!migrated.rows[0]!.ok) throw new MigrationFailure('target is not migrated (run db:bootstrap and db:migrate first)');
    const drift: string[] = [];
    for (const t of PUBLIC_TABLES) {
      const s = await columnsOf(src, 'public', t.name);
      const d = await columnsOf(dst, 'public', t.name);
      if (!sameSet(s, t.columns)) drift.push(`source ${t.name}`);
      if (!sameSet(d, [...t.columns, ...(TARGET_ONLY_COLUMNS[t.name] ?? [])])) drift.push(`target ${t.name}`);
    }
    // a column added on either side would be silently dropped or left at its default: stop instead
    if (drift.length) throw new MigrationFailure(`columns differ from the expected list: ${drift.join(', ')}`);

    step = 'empty check';
    const nonEmpty: string[] = [];
    for (const t of ['auth.users', 'auth.identities', ...PUBLIC_TABLES.map((x) => x.name)]) {
      const from = t.startsWith('auth.') ? t : `public.${q(t)}`;
      if ((await dst.query(`select 1 from ${from} limit 1`)).rowCount) nonEmpty.push(t);
    }
    if (nonEmpty.length) throw new MigrationFailure(`refused: target is not empty (${nonEmpty.join(', ')})`);

    step = 'source users';
    const ucols = new Set(await columnsOf(src, 'auth', 'users'));
    const flag = async (col: string, cond: string) => (ucols.has(col) ? (await src.query<{ n: number }>(`select count(*)::int as n from auth.users where ${cond}`)).rows[0]!.n : 0);
    const deleted = await flag('deleted_at', 'deleted_at is not null');
    const banned = await flag('banned_until', 'banned_until > now()');
    const anonymous = await flag('is_anonymous', 'is_anonymous is true');
    log(`source auth.users: deleted=${deleted} banned=${banned} anonymous=${anonymous}`);
    // the new schema cannot represent these states; copying would silently reactivate the account
    if (deleted + banned + anonymous > 0) throw new MigrationFailure('refused: source has deleted, banned or anonymous users (decide per account first)');
    const h = await src.query<{ bcrypt: number; empty: number; other: number }>(
      `select count(*) filter (where encrypted_password ~ '^\\$2[aby]\\$')::int as bcrypt,
              count(*) filter (where coalesce(encrypted_password, '') = '')::int as empty,
              count(*) filter (where coalesce(encrypted_password, '') <> '' and encrypted_password !~ '^\\$2[aby]\\$')::int as other
         from auth.users`,
    );
    const hs = h.rows[0]!;
    log(`password hashes: bcrypt=${hs.bcrypt} empty=${hs.empty} other=${hs.other}`);
    const skippedIds = (await src.query<{ n: number }>(`select count(*)::int as n from auth.identities where not (${IDENTITY_FILTER})`)).rows[0]!.n;
    const noIdentity = (
      await src.query<{ n: number }>(`select count(*)::int as n from auth.users u where not exists (select 1 from auth.identities i where i.user_id = u.id and i.${IDENTITY_FILTER})`)
    ).rows[0]!.n;
    log(`identities of other providers skipped: ${skippedIds}, users without a google/apple/email identity: ${noIdentity}`);

    step = 'copy auth.users';
    await copyRows(src, dst, AUTH_USER_SELECT, ['id'], 'auth.users', AUTH_USER_COLUMNS, batchSize);
    step = 'copy auth.identities';
    await copyRows(src, dst, IDENTITY_SELECT, IDENTITY_ORDER, 'auth.identities', IDENTITY_COLUMNS, batchSize);
    for (const t of PUBLIC_TABLES) {
      step = `copy ${t.name}`;
      await copyRows(src, dst, `select ${t.columns.map(q).join(', ')} from public.${q(t.name)}`, t.order, `public.${q(t.name)}`, t.columns, batchSize);
    }
    if (opts.afterCopy) await opts.afterCopy(dst);

    step = 'verify';
    let mismatches = 0;
    const compare = (label: string, a: number, b: number) => {
      log(`${label}: source=${a} target=${b}${a === b ? '' : ' MISMATCH'}`);
      if (a !== b) mismatches++;
    };
    compare('auth.users', await countOf(src, 'auth.users'), await countOf(dst, 'auth.users'));
    compare('auth.identities', await countOf(src, `auth.identities where ${IDENTITY_FILTER}`), await countOf(dst, 'auth.identities'));
    const counts = new Map<string, [number, number]>();
    for (const t of PUBLIC_TABLES) {
      const pair: [number, number] = [await countOf(src, `public.${q(t.name)}`), await countOf(dst, `public.${q(t.name)}`)];
      counts.set(t.name, pair);
      compare(t.name, ...pair);
    }
    // Ruling R4: auth tables are compared by count + id set (their columns differ between the two schemas)
    // identities have no carried-over id: their key is (provider, provider_id) plus the member it belongs to
    const idSets: [string, string, string, string[], string[]][] = [
      ['auth.users ids', 'auth.users', 'auth.users', ['id'], ['id']],
      ['auth.identities ids', `auth.identities where ${IDENTITY_FILTER}`, 'auth.identities', ['provider', 'provider_id', 'user_id'], IDENTITY_ORDER],
    ];
    for (const [label, sFrom, dFrom, cols, order] of idSets) {
      const same = (await checksum(src, cols, sFrom, order)) === (await checksum(dst, cols, dFrom, order));
      log(`${label}: ${same ? 'match' : 'MISMATCH'}`);
      if (!same) mismatches++;
    }
    for (const t of PUBLIC_TABLES) {
      const from = `public.${q(t.name)}`;
      const same = (await checksum(src, t.columns, from, t.order)) === (await checksum(dst, t.columns, from, t.order));
      log(`checksum ${t.name}: ${same ? 'match' : 'MISMATCH'}`);
      if (!same) mismatches++;
    }
    const profiles = await countOf(dst, 'public.profiles');
    const users = await countOf(dst, 'auth.users');
    log(`profiles=${profiles} auth.users=${users}${profiles === users ? '' : ' MISMATCH'}`);
    if (profiles !== users) mismatches++;
    const [sSent, dSent] = counts.get('sentiment_analysis')!;
    log(`sentiment_analysis rows added during copy: ${dSent - sSent}`);
    if (mismatches) throw new MigrationFailure(`verification failed: ${mismatches} mismatches`);

    step = 'foreign keys';
    let orphans = 0;
    for (const fk of await readForeignKeys(dst)) {
      const n = await orphanCount(dst, fk);
      if (n) log(`orphan rows: ${fk.childSchema}.${fk.child} (${fk.name}) ${n}`);
      orphans += n;
    }
    if (orphans) throw new MigrationFailure(`foreign key check failed: ${orphans} orphan rows`);

    if (opts.media) {
      step = 'media';
      await copyMedia(src, opts.media, log);
    }

    // the source is ended before the target commit so that nothing fallible runs after the commit
    step = 'end source';
    await src.query('rollback');
    step = 'commit';
    if (lost.length) throw new MigrationFailure('connection lost before commit');
    target = 'committing';
    await dst.query('commit');
    target = 'committed';
    log('migration done');
    return 0;
  } catch (err) {
    if (err instanceof MigrationFailure) {
      log(err.message);
    } else {
      // pg and fetch messages can carry row values, hosts or URLs: only the code and schema names are printed
      const e = err as { code?: string; table?: string; constraint?: string; column?: string; name?: string };
      const where = [e.table, e.column, e.constraint].filter(Boolean).join(' ');
      log(`failed at ${step}: ${e.code ?? e.name ?? 'error'}${where ? ` (${where})` : ''}`);
    }
    if (lost.length) log(`connection lost: ${[...new Set(lost)].join(', ')}`);
    if (target === 'open') {
      const rolledBack = await dst.query('rollback').then(
        () => true,
        () => false,
      );
      log(rolledBack ? 'target rolled back' : 'target not committed (connection lost; the server discards the open transaction)');
    } else if (target === 'committing') {
      log((err as { code?: string }).code ? 'target rolled back (commit rejected)' : 'target commit status unknown: check whether the target is empty before re-running');
    } else if (target === 'committed') {
      log('target committed');
    }
    return 1;
  } finally {
    await src.end().catch(() => {});
    await dst.end().catch(() => {});
  }
}

// Runs inside the open target transaction: any failure here rolls the database back too.
// S3 writes are idempotent (same key, same bytes), so a re-run after a failure is safe.
async function copyMedia(src: pg.ClientBase, media: NonNullable<MigrateOptions['media']>, log: (l: string) => void): Promise<void> {
  const objects = await media.source.list();
  const bad = objects.filter((o) => !isMediaKey(o.key)).length;
  // keys go into a URL that carries the service key, so nothing is downloaded unless every key is a media key
  if (bad) throw new MigrationFailure(`media refused: ${bad} object keys are not <uuid>/<uuid>/<image|audio>.<ext>`);
  const srcBytes = objects.reduce((s, o) => s + o.size, 0);

  // independent count of the same bucket from Supabase's own catalog (absent outside Supabase)
  const hasCatalog = (await src.query<{ ok: boolean }>(`select to_regclass('storage.objects') is not null as ok`)).rows[0]!.ok;
  if (hasCatalog) {
    const c = await src.query<{ n: number; bytes: string }>(
      `select count(*)::int as n, coalesce(sum((metadata ->> 'size')::bigint), 0)::text as bytes from storage.objects where bucket_id = 'media'`,
    );
    const { n, bytes } = c.rows[0]!;
    log(`media catalog: ${n} objects ${bytes} bytes, listed: ${objects.length} objects ${srcBytes} bytes`);
    if (n !== objects.length || Number(bytes) !== srcBytes) throw new MigrationFailure('media listing does not match storage.objects');
  }

  const keys = new Set(objects.map((o) => o.key));
  const refs = await src.query<{ p: string }>(
    `select image_path as p from public.snaps where image_path is not null and image_path <> ''
     union all select audio_path from public.snaps where audio_path is not null and audio_path <> ''`,
  );
  log(`media referenced by snaps: ${refs.rowCount}, missing in bucket: ${refs.rows.filter((r) => !keys.has(r.p)).length}`);

  let upCount = 0;
  let upBytes = 0;
  let missing = 0;
  let sizeMismatch = 0;
  for (const o of objects) {
    const file = await media.source.download(o.key);
    if (!file) {
      missing++;
      continue;
    }
    if (file.body.length !== o.size) {
      sizeMismatch++;
      continue;
    }
    await media.target.put(o.key, file.body, o.contentType ?? file.contentType);
    upCount++;
    upBytes += file.body.length;
  }
  let dstCount = 0;
  let dstBytes = 0;
  for (const o of objects) {
    const size = await media.target.size(o.key);
    if (size === null) continue;
    dstCount++;
    dstBytes += size;
  }
  log(`media: source=${objects.length} objects ${srcBytes} bytes, uploaded=${upCount} objects ${upBytes} bytes, target=${dstCount} objects ${dstBytes} bytes`);
  if (missing) throw new MigrationFailure(`media missing during download: ${missing} objects`);
  if (sizeMismatch) throw new MigrationFailure(`media size mismatch: ${sizeMismatch} objects`);
  if (upCount !== objects.length || dstCount !== objects.length || upBytes !== srcBytes || dstBytes !== srcBytes) {
    throw new MigrationFailure('media count or bytes mismatch');
  }
}

type ListEntry = { name: string; id: string | null; metadata: { size?: number; mimetype?: string } | null };

// Supabase Storage REST with the service key. Errors carry status codes only (never the URL or the key).
export class SupabaseMediaSource implements MediaSource {
  private readonly fetchImpl: typeof fetch;
  private readonly retryDelayMs: number;
  private readonly pageSize: number;
  private readonly timeoutMs: number;
  private readonly bucket: string;

  constructor(
    private readonly baseUrl: string,
    private readonly serviceKey: string,
    opts: { fetchImpl?: typeof fetch; retryDelayMs?: number; pageSize?: number; timeoutMs?: number; bucket?: string } = {},
  ) {
    this.bucket = opts.bucket ?? 'media';
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.retryDelayMs = opts.retryDelayMs ?? 1000;
    this.pageSize = opts.pageSize ?? 1000;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { apikey: this.serviceKey };
    // legacy service_role keys are JWTs and go in Authorization too; new sb_secret_ keys only in apikey
    if (this.serviceKey.startsWith('eyJ')) h.authorization = `Bearer ${this.serviceKey}`;
    return h;
  }

  // 3 attempts on network errors, 429 and 5xx
  private async request(what: string, url: URL, init: RequestInit): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      let res: Response | null = null;
      try {
        res = await this.fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs) });
      } catch {
        res = null;
      }
      const retryable = !res || res.status === 429 || res.status >= 500;
      if (!retryable || attempt === 3) {
        if (!res) throw new MigrationFailure(`${what} failed: network error`);
        return res;
      }
      await res?.body?.cancel().catch(() => undefined);
      if (this.retryDelayMs) await new Promise((r) => setTimeout(r, this.retryDelayMs * attempt));
    }
  }

  async list(): Promise<MediaObject[]> {
    const out: MediaObject[] = [];
    const walk = async (prefix: string, depth: number): Promise<void> => {
      for (let offset = 0; ; offset += this.pageSize) {
        const url = new URL(`/storage/v1/object/list/${this.bucket}`, this.baseUrl);
        const res = await this.request('media list', url, {
          method: 'POST',
          headers: { ...this.headers(), 'content-type': 'application/json' },
          body: JSON.stringify({ prefix, limit: this.pageSize, offset, sortBy: { column: 'name', order: 'asc' } }),
        });
        if (!res.ok) throw new MigrationFailure(`media list failed: HTTP ${res.status}`);
        const page = (await res.json()) as ListEntry[];
        if (!Array.isArray(page)) throw new MigrationFailure('media list failed: unexpected answer');
        for (const e of page) {
          if (e.id === null) {
            // folders: <userId>/<snapId>/ hold the files; anything deeper is not a media key and is refused later
            if (depth < 2) await walk(`${prefix}${e.name}/`, depth + 1);
            else out.push({ key: `${prefix}${e.name}/`, size: 0, contentType: null });
          } else {
            out.push({ key: `${prefix}${e.name}`, size: Number(e.metadata?.size ?? -1), contentType: e.metadata?.mimetype ?? null });
          }
        }
        if (page.length < this.pageSize) break;
      }
    };
    await walk('', 0);
    return out;
  }

  async download(key: string): Promise<{ body: Buffer; contentType: string } | null> {
    if (!isMediaKey(key)) throw new MigrationFailure('media key rejected');
    const url = new URL(`/storage/v1/object/${this.bucket}/${key}`, this.baseUrl);
    if (url.pathname !== `/storage/v1/object/${this.bucket}/${key}`) throw new MigrationFailure('media key rejected');
    const res = await this.request('media download', url, { method: 'GET', headers: this.headers() });
    if (res.status === 400 || res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!res.ok) throw new MigrationFailure(`media download failed: HTTP ${res.status}`);
    return { body: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? 'application/octet-stream' };
  }
}

export class S3MediaTarget implements MediaTarget {
  private readonly client: S3Client;

  constructor(
    private readonly bucket: string,
    region: string,
    client?: S3Client,
  ) {
    this.client = client ?? createS3Client(region);
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType, ContentLength: body.length }));
  }

  async size(key: string): Promise<number | null> {
    try {
      const r = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return r.ContentLength ?? null;
    } catch (err) {
      const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
  }
}

function envValue(name: string | undefined, what: string): string {
  if (!name) throw new MigrationFailure(`--${what} <env var name> is required`);
  const v = process.env[name];
  if (!v) throw new MigrationFailure(`env var ${name} (${what}) is empty`);
  return v;
}

const USAGE =
  'usage: migrate-from-supabase --source <ENV_NAME> --target <ENV_NAME> [--media] [--supabase-url <ENV_NAME>] [--service-key <ENV_NAME>] [--s3-bucket <ENV_NAME>]';

export async function main(argv: string[]): Promise<number> {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        source: { type: 'string' },
        target: { type: 'string' },
        media: { type: 'boolean', default: false },
        'supabase-url': { type: 'string', default: 'SUPABASE_URL' },
        'service-key': { type: 'string', default: 'SUPABASE_SERVICE_ROLE_KEY' },
        's3-bucket': { type: 'string', default: 'MINDSNAP_S3_BUCKET' },
      },
      strict: true,
      allowPositionals: false,
    });
    const sourceUrl = envValue(values.source, 'source');
    const targetUrl = envValue(values.target, 'target');
    let media: MigrateOptions['media'];
    if (values.media) {
      const supabaseUrl = envValue(values['supabase-url'], 'supabase-url');
      if (!/^https:\/\/[^/@]+\/?$/.test(supabaseUrl)) throw new MigrationFailure('--supabase-url must be https://<host>');
      media = {
        source: new SupabaseMediaSource(supabaseUrl, envValue(values['service-key'], 'service-key')),
        target: new S3MediaTarget(envValue(values['s3-bucket'], 's3-bucket'), process.env.MINDSNAP_AWS_REGION || 'ap-northeast-2'),
      };
    }
    return await migrate({ sourceUrl, targetUrl, media });
  } catch (err) {
    console.error(err instanceof MigrationFailure ? err.message : USAGE);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
