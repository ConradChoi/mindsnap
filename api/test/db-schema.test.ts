import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withService } from '../src/db/context.js';
import { setupTestDb } from './helpers/db.js';
import { createUser } from './helpers/users.js';

let t: Awaited<ReturnType<typeof setupTestDb>>;
beforeAll(async () => {
  t = await setupTestDb();
});
afterAll(() => t.close());

const ON = '21111111-1111-4111-8111-111111111111';
const OFF = '22222222-2222-4222-8222-222222222222';

const sentiment = (userId: string) =>
  withService(t.pool, (tx) => tx.query('select source_table, status from public.sentiment_analysis where user_id = $1', [userId]));

describe('schema port', () => {
  beforeAll(async () => {
    await createUser(t.pool, ON, 'on@example.com');
    await createUser(t.pool, OFF, 'off@example.com');
    await withService(t.pool, (tx) => tx.query('update public.profiles set sentiment_analysis_enabled = false where id = $1', [OFF]));
  });

  it('creates a profile row for a new auth user (default analysis on)', async () => {
    const r = await withService(t.pool, (tx) => tx.query('select sentiment_analysis_enabled as e from public.profiles where id = $1', [ON]));
    expect(r.rows).toEqual([{ e: true }]);
  });

  it('refreshes updated_at on snap update', async () => {
    const id = (
      await withService(t.pool, (tx) =>
        tx.query("insert into public.snaps (user_id, title, updated_at) values ($1, 't', '2020-01-01') returning id", [ON]),
      )
    ).rows[0].id;
    const r = await withService(t.pool, (tx) =>
      tx.query("update public.snaps set title = 'u' where id = $1 returning updated_at > '2021-01-01' as fresh", [id]),
    );
    expect(r.rows[0].fresh).toBe(true);
  });

  it('opted-out user: snap with note creates no sentiment row', async () => {
    await withService(t.pool, (tx) => tx.query("insert into public.snaps (user_id, title, note) values ($1, 't', 'hello')", [OFF]));
    expect((await sentiment(OFF)).rows).toEqual([]);
  });

  it('opted-in user: snap with note creates one pending row; empty note creates none', async () => {
    await withService(t.pool, (tx) => tx.query("insert into public.snaps (user_id, title, note) values ($1, 't', 'hello')", [ON]));
    await withService(t.pool, (tx) => tx.query("insert into public.snaps (user_id, title, note) values ($1, 't2', '  ')", [ON]));
    await withService(t.pool, (tx) => tx.query("insert into public.snaps (user_id, title) values ($1, 't3')", [ON]));
    expect((await sentiment(ON)).rows).toEqual([{ source_table: 'snap', status: 'pending' }]);
  });

  it('remember_today and mood_records insert create pending rows', async () => {
    await withService(t.pool, (tx) =>
      tx.query(
        "insert into public.remember_today (user_id, mood_level, memorable_event, reason, cause, improvement, action, summary) values ($1, 3, 'e', 'r', 'c', 'i', 'a', 's')",
        [ON],
      ),
    );
    await withService(t.pool, (tx) => tx.query("insert into public.mood_records (user_id, mood_level, note) values ($1, 4, 'fine')", [ON]));
    const rows = (await sentiment(ON)).rows.map((r) => r.source_table).sort();
    expect(rows).toEqual(['mood_record', 'remember_today', 'snap']);
  });

  it('has a partial index for the worker claim (pending rows by created_at)', async () => {
    const r = await t.adminPool.query("select indexdef from pg_indexes where schemaname = 'public' and indexname = 'sentiment_analysis_pending_idx'");
    expect(r.rows[0]?.indexdef).toMatch(/\(created_at\) WHERE \(status = 'pending'::text\)/);
  });

  it('every security definer function pins search_path to public, pg_temp', async () => {
    const r = await t.adminPool.query(
      `select n.nspname || '.' || p.proname as fn, p.proconfig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where p.prosecdef and n.nspname in ('public', 'auth') order by 1`,
    );
    expect(r.rows.map((x) => x.fn)).toEqual(['public.handle_new_user', 'public.notify_analyze_sentiment']);
    for (const row of r.rows) expect(row.proconfig).toEqual(['search_path=public, pg_temp']);
  });

  it('is idempotent when applied again', async () => {
    const { applyMigrations } = await import('../src/db/apply.js');
    await applyMigrations(t.adminUrl);
  });
});
