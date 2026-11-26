import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pathOk } from '../data/records.js';
import { UUID_RE } from '../data/rows.js';
import { withService } from '../db/context.js';
import { requireUser } from '../http/auth.js';
import { sendError } from '../http/errors.js';

const MB = 1024 * 1024;
const MAX_BYTES = { image: 10 * MB, audio: 20 * MB } as const;
const UPLOAD_TTL_SECONDS = 300;
const VIEW_TTL_SECONDS = 3600;

// same 10 types as the app's lib/storage.ts extensionFromMime table
const EXTENSIONS: Record<string, { kind: 'image' | 'audio'; ext: string }> = {
  'image/jpeg': { kind: 'image', ext: 'jpg' },
  'image/jpg': { kind: 'image', ext: 'jpg' },
  'image/png': { kind: 'image', ext: 'png' },
  'image/webp': { kind: 'image', ext: 'webp' },
  'image/gif': { kind: 'image', ext: 'gif' },
  'audio/webm': { kind: 'audio', ext: 'webm' },
  'audio/mp4': { kind: 'audio', ext: 'm4a' },
  'audio/wav': { kind: 'audio', ext: 'wav' },
  'audio/mpeg': { kind: 'audio', ext: 'mp3' },
  'audio/aac': { kind: 'audio', ext: 'aac' },
};

const uploadBody = z
  .object({ snapId: z.string().regex(UUID_RE), kind: z.enum(['image', 'audio']), contentType: z.string().max(100), size: z.number().int().min(1) })
  .strict();
const pathsBody = z.object({ paths: z.array(z.string().max(300)).min(1).max(50) }).strict();

// own path = <userId>/<snapId>/<image|audio>.<ext>, checked with the same rule snaps use for image_path/audio_path
function isOwnPath(path: string, userId: string): boolean {
  const parts = path.split('/');
  if (parts.length !== 3 || !UUID_RE.test(parts[1]!)) return false;
  const kind = parts[2]!.split('.')[0];
  return (kind === 'image' || kind === 'audio') && pathOk(path, userId, parts[1]!, kind);
}

export function registerMediaRoutes(app: FastifyInstance): void {
  app.post('/v1/media/upload-url', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const p = uploadBody.safeParse(req.body);
    if (!p.success) return sendError(reply, 'validation', '요청 형식이 올바르지 않습니다.');
    const { kind, contentType, size } = p.data;
    const snapId = p.data.snapId.toLowerCase(); // same normalisation as POST /v1/snaps, so the path matches the stored id
    const type = EXTENSIONS[contentType];
    if (!type || type.kind !== kind) return sendError(reply, 'validation', '지원하지 않는 파일 형식입니다.');
    if (size > MAX_BYTES[kind]) return sendError(reply, 'validation', '파일이 너무 큽니다.');
    // Ruling R10: the app uploads first and inserts the snap afterwards (lib/supabase-service.ts createSnap), so the row
    // may not exist yet. The key is always under the caller's own prefix, so a missing row is fine (the daily orphan sweep
    // removes files of snaps that were never created). An id already used by another user's snap is refused: the service
    // role sees past RLS here, and the answer is the same 404 a missing record gets elsewhere.
    const owner = await withService(app.deps.pool, (tx) => tx.query<{ user_id: string }>('select user_id from public.snaps where id = $1', [snapId]));
    if (owner.rows[0] && owner.rows[0].user_id !== userId) return sendError(reply, 'not_found', '기록을 찾을 수 없습니다.');
    const path = `${userId}/${snapId}/${kind}.${type.ext}`;
    const url = await app.deps.storage.presignPut(path, contentType, size, UPLOAD_TTL_SECONDS);
    return { path, url, headers: { 'Content-Type': contentType, 'Content-Length': String(size) } };
  });

  app.post('/v1/media/signed-urls', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const p = pathsBody.safeParse(req.body);
    if (!p.success) return sendError(reply, 'validation', '요청 형식이 올바르지 않습니다.');
    if (!p.data.paths.every((x) => isOwnPath(x, userId))) return sendError(reply, 'forbidden', '접근 권한이 없습니다.');
    const urls: Record<string, string> = {};
    for (const path of new Set(p.data.paths)) urls[path] = await app.deps.storage.presignGet(path, VIEW_TTL_SECONDS);
    return { urls };
  });

  app.post('/v1/media/delete', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const p = pathsBody.safeParse(req.body);
    if (!p.success) return sendError(reply, 'validation', '요청 형식이 올바르지 않습니다.');
    if (!p.data.paths.every((x) => isOwnPath(x, userId))) return sendError(reply, 'forbidden', '접근 권한이 없습니다.');
    await app.deps.storage.delete([...new Set(p.data.paths)]);
    return reply.code(204).send();
  });
}
