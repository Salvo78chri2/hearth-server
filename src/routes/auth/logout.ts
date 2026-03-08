import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq } from 'drizzle-orm';
import { refreshTokens } from '../../db/schema/index.js';

export async function logoutHandler(
  this: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply
) {
  // request.user is set by the authenticate preHandler
  await this.db
    .delete(refreshTokens)
    .where(eq(refreshTokens.userId, request.user.id));

  return reply.send({ message: 'Logged out' });
}
