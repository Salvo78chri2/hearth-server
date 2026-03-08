import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';

export default async function healthRoutes(fastify: FastifyInstance) {
  fastify.get('/health', {
    schema: {
      response: {
        200: Type.Object({ status: Type.Literal('ok') }),
      },
    },
  }, async (_request, _reply) => {
    return { status: 'ok' as const };
  });
}
