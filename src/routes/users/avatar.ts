import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import { mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { users } from '../../db/schema/users.js';
import { eq } from 'drizzle-orm';

const UPLOADS_ROOT =
  process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads');
const AVATARS_DIR = path.join(UPLOADS_ROOT, 'avatars');

const ALLOWED_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const;
const MAX_FILE_SIZE = 2 * 1024 * 1024; // 2MB

function extFromMime(mime: string): string {
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/png') return 'png';
  return 'webp';
}

export async function avatarUploadHandler(
  this: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply
) {
  const data = await request.file({ limits: { fileSize: MAX_FILE_SIZE } });

  if (!data) {
    return reply.code(400).send({ error: 'No file uploaded' });
  }

  if (!ALLOWED_MIMES.includes(data.mimetype as (typeof ALLOWED_MIMES)[number])) {
    data.file.resume();
    return reply.code(400).send({ error: 'Invalid file type. Use JPEG, PNG, or WebP.' });
  }

  await mkdir(AVATARS_DIR, { recursive: true });

  const filename = `${randomUUID()}.${extFromMime(data.mimetype)}`;
  const filepath = path.join(AVATARS_DIR, filename);

  await pipeline(data.file, createWriteStream(filepath));

  if (data.file.truncated) {
    await unlink(filepath).catch(() => {});
    return reply.code(400).send({ error: 'File too large. Max 2MB.' });
  }

  const avatarUrl = `/uploads/avatars/${filename}`;

  await this.db
    .update(users)
    .set({ avatarUrl, updatedAt: new Date() })
    .where(eq(users.id, (request as FastifyRequest & { user: { id: string } }).user.id));

  return reply.send({ avatarUrl });
}
