import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withService, withUser } from '../src/db/context.js';
import { setupTestDb } from './helpers/db.js';

let t: Awaited<ReturnType<typeof setupTestDb>>;
beforeAll(async () => {
  t = await setupTestDb();
});
afterAll(() => t.close());

const UID = '11111111-1111-4111-8111-111111111111';

describe('db context and roles', () => {
  it('mindsnap_app is a non-owner login role limited to 10 connections', async () => {
    const r = await t.adminPool.query("select rolcanlogin, rolsuper, rolconnlimit from pg_roles where rolname = 'mindsnap_app'");
    expect(r.rows[0]).toEqual({ rolcanlogin: true, rolsuper: false, rolconnlimit: 10 });
    const s = await t.pool.query('show statement_timeout');
    expect(s.rows[0].statement_timeout).toBe('15s');
  });

  it('withUser sets role, user id and UTC', async () => {
    const r = await withUser(t.pool, UID, (tx) =>
      tx.query("select current_user as u, current_setting('mindsnap.user_id', true) as uid, current_setting('timezone') as tz"),
    );
    expect(r.rows[0]).toEqual({ u: 'mindsnap_authenticated', uid: UID, tz: 'UTC' });
  });

  it('withService runs as mindsnap_service', async () => {
    const r = await withService(t.pool, (tx) => tx.query('select current_user as u'));
    expect(r.rows[0].u).toBe('mindsnap_service');
  });

  it('withUser rejects a non-uuid id', async () => {
    await expect(withUser(t.pool, 'x', async () => 1)).rejects.toThrow(/UUID/);
  });
});
