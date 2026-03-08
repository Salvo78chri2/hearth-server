import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { verifyAccessToken } from '../services/auth.service.js';

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
  interface FastifyRequest {
    user: { id: string };
  }
}

export default fp(
  async function authPlugin(fastify: FastifyInstance) {
    fastify.decorate(
      'authenticate',
      async function (request: FastifyRequest, reply: FastifyReply) {
        const authHeader = request.headers.authorization;
        if (!authHeader?.startsWith('Bearer ')) {
          return reply
            .code(401)
            .send({ error: 'Missing or malformed authorization header' });
        }
        const token = authHeader.slice(7);
        try {
          const payload = await verifyAccessToken(fastify.config.JWT_SECRET, token);
          if (!payload.sub) {
            return reply
              .code(401)
              .send({ error: 'Invalid token: missing subject' });
          }
          request.user = { id: payload.sub };
        } catch {
          return reply
            .code(401)
            .send({ error: 'Invalid or expired access token' });
        }
      }
    );
  },
  { name: 'auth' }
);
