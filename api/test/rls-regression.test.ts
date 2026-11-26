import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withService, withUser } from '../src/db/context.js';
import { setupTestDb } from './helpers/db.js';
import { createUser } from './helpers/users.js';

let t: Awaited<ReturnType<typeof setupTestDb>>;
beforeAll(async () => {
  t = await setupTestDb();
});
afterAll(() => t.close());

const A = '31111111-1111-4111-8111-111111111111';
const B = '32222222-2222-4222-8222-222222222222';
const TABLES = ['profiles', 'snaps', 'mood_records', 'remember_today', 'activity_log', 'personality_test_results', 'sentiment_analysis'];

let snapB: string;
beforeAll(async () => {
  await createUser(t.pool, A, 'a@example.com');
  await createUser(t.pool, B, 'b@example.com');
  await withService(t.pool, async (tx) => {
    for (const u of [A, B]) {
      await tx.query("insert into public.snaps (user_id, title, note) values ($1, 's', 'n')", [u]);
      await tx.query('insert into public.mood_records (user_id, mood_level) values ($1, 3)', [u]);
      await tx.query(
        "insert into public.remember_today (user_id, mood_level, memorable_event, reason, cause, improvement, action, summary) values ($1, 3, 'e', 'r', 'c', 'i', 'a', 's')",
        [u],
      );
      await tx.query("insert into public.activity_log (user_id, action, category) values ($1, 'a', 'c')", [u]);
      await tx.query("insert into public.personality_test_results (user_id, test_type, result_key) values ($1, 'shape', 'k')", [u]);
    }
    await tx.query("insert into public.personality_test_content (test_type, content_key, content) values ('shape', 'k', '{}')");
  });
  snapB = (await withService(t.pool, (tx) => tx.query('select id from public.snaps where user_id = $1', [B]))).rows[0].id;
});

describe('RLS regression', () => {
  it.each(TABLES)('%s: user A sees only own rows', async (table) => {
    const r = await withUser(t.pool, A, (tx) => tx.query(`select * from public.${table}`));
    expect(r.rows.length).toBeGreaterThan(0);
    for (const row of r.rows) expect(row.user_id ?? row.id).toBe(A);
  });

  it('personality_test_content is readable by everyone but not writable', async () => {
    const r = await withUser(t.pool, A, (tx) => tx.query('select * from public.personality_test_content'));
    expect(r.rows).toHaveLength(1);
    await expect(
      withUser(t.pool, A, (tx) => tx.query("insert into public.personality_test_content values ('shape', 'x', '{}')")),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it("A cannot update B's snap", async () => {
    const r = await withUser(t.pool, A, (tx) => tx.query("update public.snaps set title = 'x' where id = $1", [snapB]));
    expect(r.rowCount).toBe(0);
  });

  it('A can update own snap', async () => {
    const r = await withUser(t.pool, A, (tx) => tx.query("update public.snaps set title = 'mine' where user_id = $1", [A]));
    expect(r.rowCount).toBe(1);
  });

  it('delete is denied (42501)', async () => {
    await expect(withUser(t.pool, A, (tx) => tx.query('delete from public.snaps'))).rejects.toMatchObject({ code: '42501' });
  });

  it("insert for another user's id violates RLS", async () => {
    await expect(
      withUser(t.pool, A, (tx) => tx.query("insert into public.snaps (user_id, title) values ($1, 'x')", [B])),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/row-level security/) });
  });

  it('sentiment_analysis insert is denied (42501)', async () => {
    await expect(
      withUser(t.pool, A, (tx) =>
        tx.query("insert into public.sentiment_analysis (user_id, source_table, source_id) values ($1, 'snap', gen_random_uuid())", [A]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('activity_log is immutable for users', async () => {
    await expect(withUser(t.pool, A, (tx) => tx.query("update public.activity_log set action = 'x'"))).rejects.toMatchObject({ code: '42501' });
  });

  it('a user can still create a sentiment pending row through the trigger', async () => {
    await withUser(t.pool, A, (tx) => tx.query("insert into public.snaps (user_id, title, note) values ($1, 't', 'text')", [A]));
    const r = await withUser(t.pool, A, (tx) => tx.query("select status from public.sentiment_analysis where status = 'pending'"));
    expect(r.rows.length).toBeGreaterThan(0);
  });
});
