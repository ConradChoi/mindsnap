import { describe, expect, it } from 'vitest';
import { createPool } from '../src/db/pool.js';

describe('createPool', () => {
  it('keeps headroom under the mindsnap_app CONNECTION LIMIT 10 (max 8: room for a restart overlap / manual session)', async () => {
    const pool = createPool('postgres://nobody@127.0.0.1:1/none', () => {});
    expect(pool.options.max).toBe(8);
    await pool.end();
  });
});
