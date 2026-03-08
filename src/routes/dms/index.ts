import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { dmChannels, messages } from '../../db/schema/index.js';
import { users } from '../../db/schema/index.js';
import { eq, and, or, desc, lt, inArray } from 'drizzle-orm';

type AuthRequest = FastifyRequest & { user: { id: string } };

export default async function dmRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  // POST /dms — open or get existing DM channel
  app.post(
    '/dms',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: Type.Object({ targetUserId: Type.String() }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const userId = (request as AuthRequest).user.id;
      const { targetUserId } = request.body as { targetUserId: string };

      if (userId === targetUserId) {
        return reply.code(400).send({ error: 'Cannot DM yourself' });
      }

      // Check existing DM
      const [existing] = await this.db
        .select()
        .from(dmChannels)
        .where(
          or(
            and(eq(dmChannels.user1Id, userId), eq(dmChannels.user2Id, targetUserId)),
            and(eq(dmChannels.user1Id, targetUserId), eq(dmChannels.user2Id, userId))
          )
        );

      if (existing) {
        const [other] = await this.db
          .select({ id: users.id, email: users.email, displayName: users.displayName, avatarUrl: users.avatarUrl })
          .from(users)
          .where(eq(users.id, targetUserId));
        return reply.send({
          id: existing.id,
          otherUser: other ?? null,
          createdAt: existing.createdAt.toISOString(),
        });
      }

      // Ensure canonical ordering (lower UUID first)
      const [u1, u2] = [userId, targetUserId].sort();
      const [dm] = await this.db
        .insert(dmChannels)
        .values({ user1Id: u1, user2Id: u2 })
        .returning();

      const [other] = await this.db
        .select({ id: users.id, email: users.email, displayName: users.displayName, avatarUrl: users.avatarUrl })
        .from(users)
        .where(eq(users.id, targetUserId));

      return reply.code(201).send({
        id: dm.id,
        otherUser: other ?? null,
        createdAt: dm.createdAt.toISOString(),
      });
    }.bind(fastify)
  );

  // GET /dms — list user's DM channels
  app.get(
    '/dms',
    {
      preHandler: [fastify.authenticate],
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const userId = (request as AuthRequest).user.id;

      const dms = await this.db
        .select()
        .from(dmChannels)
        .where(or(eq(dmChannels.user1Id, userId), eq(dmChannels.user2Id, userId)));

      if (dms.length === 0) return reply.send([]);

      const otherUserIds = dms.map((d) => (d.user1Id === userId ? d.user2Id : d.user1Id));
      const otherUsers = await this.db
        .select({ id: users.id, email: users.email, displayName: users.displayName, avatarUrl: users.avatarUrl })
        .from(users)
        .where(inArray(users.id, otherUserIds));

      const userMap = new Map(otherUsers.map((u) => [u.id, u]));

      return reply.send(
        dms.map((d) => {
          const otherId = d.user1Id === userId ? d.user2Id : d.user1Id;
          return {
            id: d.id,
            otherUser: userMap.get(otherId) ?? null,
            createdAt: d.createdAt.toISOString(),
          };
        })
      );
    }.bind(fastify)
  );

  // GET /dms/:id/messages — get DM messages (reuses message table with dm channel id as channelId)
  app.get(
    '/dms/:id/messages',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String() }),
        querystring: Type.Object({
          before: Type.Optional(Type.String()),
          limit: Type.Optional(Type.Number({ minimum: 1, maximum: 100 })),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const userId = (request as AuthRequest).user.id;
      const { id: dmId } = request.params as { id: string };
      const { before, limit = 50 } = request.query as { before?: string; limit?: number };

      // Verify user is participant
      const [dm] = await this.db
        .select()
        .from(dmChannels)
        .where(
          and(
            eq(dmChannels.id, dmId),
            or(eq(dmChannels.user1Id, userId), eq(dmChannels.user2Id, userId))
          )
        );
      if (!dm) return reply.code(403).send({ error: 'Forbidden' });

      let conditions = and(eq(messages.channelId, dmId), eq(messages.deleted, false));
      if (before) {
        const [beforeMsg] = await this.db
          .select({ createdAt: messages.createdAt })
          .from(messages)
          .where(eq(messages.id, before));
        if (beforeMsg) {
          conditions = and(
            eq(messages.channelId, dmId),
            eq(messages.deleted, false),
            lt(messages.createdAt, beforeMsg.createdAt)
          );
        }
      }

      const rawMessages = await this.db
        .select()
        .from(messages)
        .where(conditions!)
        .orderBy(desc(messages.createdAt))
        .limit(limit);

      // Build payloads inline (simpler for DMs)
      const authorIds = [...new Set(rawMessages.map((m) => m.authorId))];
      const authorRows = authorIds.length > 0
        ? await this.db
            .select({ id: users.id, email: users.email, displayName: users.displayName, avatarUrl: users.avatarUrl })
            .from(users)
            .where(inArray(users.id, authorIds))
        : [];
      const authorMap = new Map(authorRows.map((a) => [a.id, a]));

      return reply.send(
        rawMessages.map((msg) => {
          const author = authorMap.get(msg.authorId);
          return {
            id: msg.id,
            channelId: msg.channelId,
            authorId: msg.authorId,
            content: msg.content,
            type: msg.type,
            attachmentUrl: msg.attachmentUrl ?? null,
            replyToId: msg.replyToId ?? null,
            editedAt: msg.editedAt ? msg.editedAt.toISOString() : null,
            createdAt: msg.createdAt.toISOString(),
            author: {
              id: author?.id ?? msg.authorId,
              email: author?.email ?? '',
              displayName: author?.displayName ?? null,
              avatarUrl: author?.avatarUrl ?? null,
            },
            reactions: [],
          };
        })
      );
    }.bind(fastify)
  );

  // POST /dms/:id/messages — send DM
  app.post(
    '/dms/:id/messages',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String() }),
        body: Type.Object({
          content: Type.String({ minLength: 1, maxLength: 4000 }),
          replyToId: Type.Optional(Type.String()),
          type: Type.Optional(Type.String()),
          attachmentUrl: Type.Optional(Type.String()),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const userId = (request as AuthRequest).user.id;
      const { id: dmId } = request.params as { id: string };
      const { content, replyToId, type, attachmentUrl } = request.body as {
        content: string;
        replyToId?: string;
        type?: string;
        attachmentUrl?: string;
      };

      const [dm] = await this.db
        .select()
        .from(dmChannels)
        .where(
          and(
            eq(dmChannels.id, dmId),
            or(eq(dmChannels.user1Id, userId), eq(dmChannels.user2Id, userId))
          )
        );
      if (!dm) return reply.code(403).send({ error: 'Forbidden' });

      const [msg] = await this.db
        .insert(messages)
        .values({
          channelId: dmId,
          authorId: userId,
          content,
          replyToId: replyToId ?? null,
          type: type ?? 'text',
          attachmentUrl: attachmentUrl ?? null,
        })
        .returning();

      const [author] = await this.db
        .select({ id: users.id, email: users.email, displayName: users.displayName, avatarUrl: users.avatarUrl })
        .from(users)
        .where(eq(users.id, userId));

      const payload = {
        id: msg.id,
        channelId: msg.channelId,
        authorId: msg.authorId,
        content: msg.content,
        type: msg.type,
        attachmentUrl: msg.attachmentUrl ?? null,
        replyToId: msg.replyToId ?? null,
        editedAt: null,
        createdAt: msg.createdAt.toISOString(),
        author: { id: author.id, email: author.email, displayName: author.displayName, avatarUrl: author.avatarUrl },
        reactions: [],
      };

      // Notify the other user via socket
      const otherId = dm.user1Id === userId ? dm.user2Id : dm.user1Id;
      this.io.to(`user:${otherId}`).emit('dm:message', payload);
      this.io.to(`user:${userId}`).emit('dm:message', payload);

      return reply.code(201).send(payload);
    }.bind(fastify)
  );

  // GET /users/search?q=... — search users for DM
  app.get(
    '/users/search',
    {
      preHandler: [fastify.authenticate],
      schema: {
        querystring: Type.Object({ q: Type.String({ minLength: 1 }) }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { q } = request.query as { q: string };
      const userId = (request as AuthRequest).user.id;

      const results = await this.db
        .select({ id: users.id, email: users.email, displayName: users.displayName, avatarUrl: users.avatarUrl })
        .from(users)
        .where(
          or(
            eq(users.email, q),
            eq(users.displayName, q)
          )
        )
        .limit(10);

      return reply.send(results.filter((u) => u.id !== userId));
    }.bind(fastify)
  );
}
