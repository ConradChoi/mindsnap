import type { FastifyInstance } from 'fastify';
import { withService } from '../db/context.js';
import { requireUser } from '../http/auth.js';
import { sendError } from '../http/errors.js';

// DELETE /v1/account. Files and the Apple token are best effort (a failure is logged and deletion continues);
// the auth.users delete is what counts: every public table, session, identity, auth code and email token
// cascades from it. Log lines carry the user id only.
export function registerAccountRoutes(app: FastifyInstance): void {
  app.delete('/v1/account', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const { pool, storage, providers } = app.deps;

    const tokens = await withService(pool, (tx) =>
      tx.query<{ provider_refresh_token: string }>(
        "select provider_refresh_token from auth.identities where user_id = $1 and provider = 'apple' and provider_refresh_token is not null",
        [userId],
      ),
    );

    try {
      await storage.deletePrefix(`${userId}/`);
    } catch (err) {
      req.log.error({ err, userId }, 'account delete: storage cleanup failed, leftover files remain under the user folder');
    }

    const apple = providers.apple;
    for (const row of tokens.rows) {
      if (!apple.revoke) break;
      try {
        await apple.revoke(row.provider_refresh_token);
      } catch (err) {
        req.log.error({ err, userId }, 'account delete: apple token revoke failed, continuing');
      }
    }

    const r = await withService(pool, (tx) => tx.query('delete from auth.users where id = $1', [userId]));
    // 0 rows: a parallel request for the same member finished first, so this one no longer has a session
    if (r.rowCount === 0) return sendError(reply, 'unauthenticated', '로그인이 필요합니다.');
    req.log.info({ userId }, 'account deleted');
    return reply.code(204).send();
  });
}
