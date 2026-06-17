import Fastify from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { Env } from './config.js';
import { loadConfig } from './config.js';
import { createDb } from './db/index.js';
import { setErrorHandler } from './utils/errors.js';
import path from 'node:path';

declare module 'fastify' {
  interface FastifyInstance {
    config: Env;
    db: ReturnType<typeof createDb>['db'];
  }
}

export async function buildApp() {
  const config = await loadConfig();

  const app = Fastify({
    logger: true,
  }).withTypeProvider<TypeBoxTypeProvider>();

  app.decorate('config', config);

  const { db, queryClient } = createDb(config.DATABASE_URL);
  app.decorate('db', db);
  app.addHook('onClose', async () => {
    await queryClient.end();
  });

  await app.register(import('./plugins/cors.js'));
  await app.register(import('./plugins/rate-limit.js'));

  // Register auth plugin (JWT verification decorator)
  await app.register(import('./plugins/auth.js'));

  // Register Socket.io plugin (must be before routes that use fastify.io)
  await app.register(import('./plugins/socket.js'));

  // Multipart for file uploads (8MB limit for voice messages)
  await app.register(import('@fastify/multipart'), {
    limits: { fileSize: 8 * 1024 * 1024 },
  });

  // Serve uploaded files (avatars, voice messages, images)
  const uploadsRoot =
    process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads');
  await app.register(import('@fastify/static'), {
    root: uploadsRoot,
    prefix: '/uploads/',
    decorateReply: false,
  });

  await app.register(import('./routes/health.js'));

  // Register auth routes under /api/auth prefix
  await app.register(import('./routes/auth/index.js'), { prefix: '/api/auth' });

  // Register user routes under /api/users prefix
  await app.register(import("./routes/users/index.js"), { prefix: "/api/users" });
  await app.register(import("./routes/servers/index.js"), { prefix: "/api" });
  await app.register(import("./routes/channels/index.js"), { prefix: "/api" });
  await app.register(import('./routes/messages/index.js'), { prefix: '/api' });
  await app.register(import('./routes/moderation/index.js'), { prefix: '/api' });
  await app.register(import('./routes/dms/index.js'), { prefix: '/api' });
  await app.register(import('./routes/uploads/index.js'), { prefix: '/api' });

  // Campaign data-collection module (authenticated API + opt-in public forms)
  await app.register(import('./routes/campaigns/index.js'), { prefix: '/api' });
  await app.register(import('./routes/campaigns/public.js'), { prefix: '/public' });

  setErrorHandler(app);

  return app;
}
