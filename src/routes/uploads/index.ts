import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';

type AuthRequest = FastifyRequest & { user: { id: string } };

export default async function uploadRoutes(fastify: FastifyInstance) {
  const uploadsRoot = process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads');

  // POST /uploads/attachment — upload a file (voice message, image, etc.)
  fastify.post(
    '/uploads/attachment',
    {
      preHandler: [fastify.authenticate],
    },
    async function (request: FastifyRequest, reply: FastifyReply) {
      const data = await request.file();
      if (!data) return reply.code(400).send({ error: 'No file uploaded' });

      // Validate type
      const allowedTypes = [
        'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/wav', 'audio/mp4',
        'image/jpeg', 'image/png', 'image/gif', 'image/webp',
      ];
      if (!allowedTypes.includes(data.mimetype)) {
        return reply.code(400).send({ error: 'Unsupported file type' });
      }

      const ext = data.mimetype.split('/')[1].replace('mpeg', 'mp3');
      const filename = `${randomUUID()}.${ext}`;
      const subdir = data.mimetype.startsWith('audio') ? 'voice' : 'images';
      const dir = path.join(uploadsRoot, subdir);

      fs.mkdirSync(dir, { recursive: true });

      const filepath = path.join(dir, filename);
      await pipeline(data.file, fs.createWriteStream(filepath));

      if (data.file.truncated) {
        fs.unlinkSync(filepath);
        return reply.code(413).send({ error: 'File too large (max 8MB)' });
      }

      const url = `/uploads/${subdir}/${filename}`;
      return reply.code(201).send({ url, type: data.mimetype });
    }
  );
}
