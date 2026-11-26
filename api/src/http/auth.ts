import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { resolveAccess } from '../auth/tokens.js';
import { sendError } from './errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    userId: string | null;
  }
}

const BEARER = /^Bearer ([A-Za-z0-9_-]{20,200})$/;

// Resolves `Authorization: Bearer <access token>` to req.userId (null when absent or invalid); routes enforce with requireUser.
export function registerAuth(app: FastifyInstance): void {
  app.decorateRequest('userId', null);
  app.addHook('onRequest', async (req) => {
    const m = BEARER.exec(req.headers.authorization ?? '');
    if (!m) return;
    req.userId = await resolveAccess(app.deps.pool, m[1], { now: app.deps.now });
  });
}

// Returns the user id, or sends 401 and returns null (caller must then `return reply`).
export function requireUser(req: FastifyRequest, reply: FastifyReply): string | null {
  if (req.userId) return req.userId;
  sendError(reply, 'unauthenticated', '로그인이 필요합니다.');
  return null;
}
