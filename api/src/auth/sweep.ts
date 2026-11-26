import type { Tx } from '../db/context.js';

// Expired-row deletes shared by the request paths (small opportunistic batches) and the nightly job (large limit).
// `skip locked` keeps concurrent sweeps from waiting on each other.
export async function sweepOauthStates(tx: Tx, at: Date, limit: number): Promise<number> {
  const r = await tx.query(
    'delete from auth.oauth_states where state_hash in (select state_hash from auth.oauth_states where expires_at < $1 limit $2 for update skip locked)',
    [at, limit],
  );
  return r.rowCount;
}

export async function sweepAuthCodes(tx: Tx, at: Date, limit: number): Promise<number> {
  const r = await tx.query(
    'delete from auth.auth_codes where code_hash in (select code_hash from auth.auth_codes where expires_at < $1 limit $2 for update skip locked)',
    [at, limit],
  );
  return r.rowCount;
}
