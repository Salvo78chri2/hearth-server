import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { users } from '../../db/schema/users.js';
import { eq } from 'drizzle-orm';
import { avatarUploadHandler } from './avatar.js';

const UserResponse = Type.Object({
  id: Type.String(),
  email: Type.String(),
  displayName: Type.Union([Type.String(), Type.Null()]),
  avatarUrl: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String(),
});

export default async function userRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  // GET /me - get current user profile
  app.get(
    '/me',
    {
      preHandler: [fastify.authenticate],
      schema: { response: { 200: UserResponse } },
    },
    async function handler(this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const userId = (request as FastifyRequest & { user: { id: string } }).user.id;
      const [user] = await this.db
        .select({
          id: users.id,
          email: users.email,
          displayName: users.displayName,
          avatarUrl: users.avatarUrl,
          createdAt: users.createdAt,
        })
        .from(users)
        .where(eq(users.id, userId));

      if (!user) return reply.code(404).send({ error: 'User not found' });
      return reply.send({ ...user, createdAt: user.createdAt.toISOString() });
    }.bind(fastify)
  );

  // PATCH /me - update display name
  app.patch(
    '/me',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: Type.Object({
          displayName: Type.String({ minLength: 1, maxLength: 32 }),
        }),
        response: { 200: UserResponse },
      },
    },
    async function handler(this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const userId = (request as FastifyRequest & { user: { id: string } }).user.id;
      const { displayName } = request.body as { displayName: string };

      const [updated] = await this.db
        .update(users)
        .set({ displayName, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning({
          id: users.id,
          email: users.email,
          displayName: users.displayName,
          avatarUrl: users.avatarUrl,
          createdAt: users.createdAt,
        });

      return reply.send({ ...updated, createdAt: updated.createdAt.toISOString() });
    }.bind(fastify)
  );

  // POST /me/avatar - upload avatar image
  app.post(
    '/me/avatar',
    { preHandler: [fastify.authenticate] },
    avatarUploadHandler.bind(fastify)
  );
}
