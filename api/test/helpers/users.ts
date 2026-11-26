import type pg from 'pg';
import { withService } from '../../src/db/context.js';

export async function createUser(pool: pg.Pool, id: string, email: string): Promise<void> {
  await withService(pool, (tx) => tx.query('insert into auth.users (id, email) values ($1, $2)', [id, email]));
}
