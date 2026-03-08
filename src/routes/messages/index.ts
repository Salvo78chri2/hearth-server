import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { messages, reactions } from '../../db/schema/index.js';
import { channels, serverMembers } from '../../db/schema/index.js';
import { users } from '../../db/schema/index.js';
import { eq, and, lt, desc, inArray, sql } from 'drizzle-orm';

type AuthRequest = FastifyRequest & { user: { id: string } };

const AuthorSchema = Type.Object({
  id: Type.String(),
  email: Type.String(),
  displayName: Type.Union([Type.String(), Type.Null()]),
  avatarUrl: Type.Union([Type.String(), Type.Null()]),
});

const ReactionSchema = Type.Object({
  emoji: Type.String(),
  count: Type.Number(),
  hasReacted: Type.Boolean(),
});

const ReplySchema = Type.Optional(
  Type.Object({
    id: Type.String(),
    content: Type.String(),
    author: AuthorSchema,
  })
);

const MessageResponse = Type.Object({
  id: Type.String(),
  channelId: Type.String(),
  authorId: Type.String(),
  content: Type.String(),
  type: Type.String(),
  attachmentUrl: Type.Union([Type.String(), Type.Null()]),
  replyToId: Type.Union([Type.String(), Type.Null()]),
  replyTo: Type.Optional(
    Type.Union([
      Type.Object({
        id: Type.String(),
        content: Type.String(),
        author: AuthorSchema,
      }),
      Type.Null(),
    ])
  ),
  editedAt: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String(),
  author: AuthorSchema,
  reactions: Type.Array(ReactionSchema),
});

// Verify that the requesting user is a member of the server that owns channelId
async function requireChannelMembership(
  db: FastifyInstance['db'],
  channelId: string,
  userId: string
): Promise<{ serverId: string; role: string } | null> {
  const [channel] = await db
    .select({ serverId: channels.serverId })
    .from(channels)
    .where(eq(channels.id, channelId));

  if (!channel) return null;

  const [member] = await db
    .select({ role: serverMembers.role })
    .from(serverMembers)
    .where(
      and(
        eq(serverMembers.serverId, channel.serverId),
        eq(serverMembers.userId, userId)
      )
    );

  if (!member) return null;
  return { serverId: channel.serverId, role: member.role };
}

// Build full message objects with author, reactions, and reply context
async function buildMessagePayloads(
  db: FastifyInstance['db'],
  rawMessages: Array<{
    id: string;
    channelId: string;
    authorId: string;
    content: string;
    type: string;
    attachmentUrl: string | null;
    replyToId: string | null;
    editedAt: Date | null;
    deleted: boolean;
    createdAt: Date;
  }>,
  requestingUserId: string
) {
  if (rawMessages.length === 0) return [];

  const msgIds = rawMessages.map((m) => m.id);
  const authorIds = [...new Set(rawMessages.map((m) => m.authorId))];

  // Collect reply-to message IDs
  const replyToIds = rawMessages.map((m) => m.replyToId).filter(Boolean) as string[];

  const [authorRows, reactionRows, replyRows] = await Promise.all([
    db
      .select({
        id: users.id,
        email: users.email,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
      })
      .from(users)
      .where(inArray(users.id, authorIds)),
    msgIds.length > 0
      ? db
          .select({
            messageId: reactions.messageId,
            userId: reactions.userId,
            emoji: reactions.emoji,
          })
          .from(reactions)
          .where(inArray(reactions.messageId, msgIds))
      : Promise.resolve([]),
    replyToIds.length > 0
      ? db
          .select({
            id: messages.id,
            content: messages.content,
            authorId: messages.authorId,
          })
          .from(messages)
          .where(inArray(messages.id, replyToIds))
      : Promise.resolve([]),
  ]);

  const authorMap = new Map(authorRows.map((a) => [a.id, a]));

  // Fetch reply authors if needed
  const replyAuthorIds = [...new Set(replyRows.map((r) => r.authorId))].filter(
    (id) => !authorMap.has(id)
  );
  if (replyAuthorIds.length > 0) {
    const extraAuthors = await db
      .select({ id: users.id, email: users.email, displayName: users.displayName, avatarUrl: users.avatarUrl })
      .from(users)
      .where(inArray(users.id, replyAuthorIds));
    for (const a of extraAuthors) authorMap.set(a.id, a);
  }

  const replyMap = new Map(
    replyRows.map((r) => {
      const a = authorMap.get(r.authorId);
      return [
        r.id,
        {
          id: r.id,
          content: r.content.length > 200 ? r.content.slice(0, 200) + '...' : r.content,
          author: {
            id: a?.id ?? r.authorId,
            email: a?.email ?? '',
            displayName: a?.displayName ?? null,
            avatarUrl: a?.avatarUrl ?? null,
          },
        },
      ];
    })
  );

  // Group reactions by messageId then emoji
  type ReactionAgg = { count: number; userIds: Set<string> };
  const reactionMap = new Map<string, Map<string, ReactionAgg>>();
  for (const r of reactionRows) {
    if (!reactionMap.has(r.messageId)) {
      reactionMap.set(r.messageId, new Map());
    }
    const byEmoji = reactionMap.get(r.messageId)!;
    if (!byEmoji.has(r.emoji)) {
      byEmoji.set(r.emoji, { count: 0, userIds: new Set() });
    }
    const agg = byEmoji.get(r.emoji)!;
    agg.count++;
    agg.userIds.add(r.userId);
  }

  return rawMessages.map((msg) => {
    const author = authorMap.get(msg.authorId);
    const byEmoji = reactionMap.get(msg.id);
    const reactionList: Array<{ emoji: string; count: number; hasReacted: boolean }> = [];
    if (byEmoji) {
      for (const [emoji, agg] of byEmoji.entries()) {
        reactionList.push({
          emoji,
          count: agg.count,
          hasReacted: agg.userIds.has(requestingUserId),
        });
      }
    }

    return {
      id: msg.id,
      channelId: msg.channelId,
      authorId: msg.authorId,
      content: msg.content,
      type: msg.type,
      attachmentUrl: msg.attachmentUrl ?? null,
      replyToId: msg.replyToId ?? null,
      replyTo: msg.replyToId ? replyMap.get(msg.replyToId) ?? null : null,
      editedAt: msg.editedAt ? msg.editedAt.toISOString() : null,
      createdAt: msg.createdAt.toISOString(),
      author: {
        id: author?.id ?? msg.authorId,
        email: author?.email ?? '',
        displayName: author?.displayName ?? null,
        avatarUrl: author?.avatarUrl ?? null,
      },
      reactions: reactionList,
    };
  });
}

export default async function messageRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  // GET /channels/:channelId/messages
  app.get(
    '/channels/:channelId/messages',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ channelId: Type.String() }),
        querystring: Type.Object({
          before: Type.Optional(Type.String()),
          limit: Type.Optional(Type.Number({ minimum: 1, maximum: 100 })),
        }),
        response: {
          200: Type.Array(MessageResponse),
        },
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { channelId } = request.params as { channelId: string };
      const { before, limit = 50 } = request.query as { before?: string; limit?: number };
      const userId = (request as AuthRequest).user.id;

      const membership = await requireChannelMembership(this.db, channelId, userId);
      if (!membership) return reply.code(403).send({ error: 'Not a member of this server' });

      let query = this.db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.channelId, channelId),
            eq(messages.deleted, false)
          )
        )
        .orderBy(desc(messages.createdAt))
        .limit(limit);

      if (before) {
        // Fetch the createdAt of the "before" message for cursor pagination
        const [beforeMsg] = await this.db
          .select({ createdAt: messages.createdAt })
          .from(messages)
          .where(eq(messages.id, before));

        if (beforeMsg) {
          query = this.db
            .select()
            .from(messages)
            .where(
              and(
                eq(messages.channelId, channelId),
                eq(messages.deleted, false),
                lt(messages.createdAt, beforeMsg.createdAt)
              )
            )
            .orderBy(desc(messages.createdAt))
            .limit(limit);
        }
      }

      const rawMessages = await query;
      const payloads = await buildMessagePayloads(this.db, rawMessages, userId);
      return reply.send(payloads);
    }.bind(fastify)
  );

  // POST /channels/:channelId/messages
  app.post(
    '/channels/:channelId/messages',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ channelId: Type.String() }),
        body: Type.Object({
          content: Type.String({ minLength: 1, maxLength: 4000 }),
          replyToId: Type.Optional(Type.String()),
          type: Type.Optional(Type.String()),
          attachmentUrl: Type.Optional(Type.String()),
        }),
        response: {
          201: MessageResponse,
        },
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { channelId } = request.params as { channelId: string };
      const { content, replyToId, type, attachmentUrl } = request.body as {
        content: string;
        replyToId?: string;
        type?: string;
        attachmentUrl?: string;
      };
      const userId = (request as AuthRequest).user.id;

      const membership = await requireChannelMembership(this.db, channelId, userId);
      if (!membership) return reply.code(403).send({ error: 'Not a member of this server' });

      const [msg] = await this.db
        .insert(messages)
        .values({
          channelId,
          authorId: userId,
          content,
          replyToId: replyToId ?? null,
          type: type ?? 'text',
          attachmentUrl: attachmentUrl ?? null,
        })
        .returning();

      const [payload] = await buildMessagePayloads(this.db, [msg], userId);

      // Emit real-time event
      this.io.to(`channel:${channelId}`).emit('message:new', payload);

      return reply.code(201).send(payload);
    }.bind(fastify)
  );

  // PATCH /channels/:channelId/messages/:id
  app.patch(
    '/channels/:channelId/messages/:id',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ channelId: Type.String(), id: Type.String() }),
        body: Type.Object({
          content: Type.String({ minLength: 1, maxLength: 4000 }),
        }),
        response: {
          200: MessageResponse,
        },
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { channelId, id } = request.params as { channelId: string; id: string };
      const { content } = request.body as { content: string };
      const userId = (request as AuthRequest).user.id;

      const membership = await requireChannelMembership(this.db, channelId, userId);
      if (!membership) return reply.code(403).send({ error: 'Not a member of this server' });

      // Verify message exists and belongs to this channel
      const [existing] = await this.db
        .select({ authorId: messages.authorId, deleted: messages.deleted })
        .from(messages)
        .where(and(eq(messages.id, id), eq(messages.channelId, channelId)));

      if (!existing || existing.deleted) return reply.code(404).send({ error: 'Message not found' });
      if (existing.authorId !== userId) return reply.code(403).send({ error: 'Cannot edit another user\'s message' });

      const [updated] = await this.db
        .update(messages)
        .set({ content, editedAt: new Date() })
        .where(eq(messages.id, id))
        .returning();

      const [payload] = await buildMessagePayloads(this.db, [updated], userId);

      this.io.to(`channel:${channelId}`).emit('message:update', payload);

      return reply.send(payload);
    }.bind(fastify)
  );

  // DELETE /channels/:channelId/messages/:id
  app.delete(
    '/channels/:channelId/messages/:id',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ channelId: Type.String(), id: Type.String() }),
        response: {
          200: Type.Object({ success: Type.Boolean() }),
        },
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { channelId, id } = request.params as { channelId: string; id: string };
      const userId = (request as AuthRequest).user.id;

      const membership = await requireChannelMembership(this.db, channelId, userId);
      if (!membership) return reply.code(403).send({ error: 'Not a member of this server' });

      const [existing] = await this.db
        .select({ authorId: messages.authorId, deleted: messages.deleted })
        .from(messages)
        .where(and(eq(messages.id, id), eq(messages.channelId, channelId)));

      if (!existing || existing.deleted) return reply.code(404).send({ error: 'Message not found' });

      const isAdmin = membership.role === 'admin' || membership.role === 'owner';
      if (existing.authorId !== userId && !isAdmin) {
        return reply.code(403).send({ error: 'Cannot delete another user\'s message' });
      }

      await this.db
        .update(messages)
        .set({ deleted: true })
        .where(eq(messages.id, id));

      this.io.to(`channel:${channelId}`).emit('message:delete', { id, channelId });

      return reply.send({ success: true });
    }.bind(fastify)
  );

  // POST /channels/:channelId/messages/:id/reactions
  app.post(
    '/channels/:channelId/messages/:id/reactions',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ channelId: Type.String(), id: Type.String() }),
        body: Type.Object({
          emoji: Type.String({ minLength: 1, maxLength: 32 }),
        }),
        response: {
          200: MessageResponse,
        },
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { channelId, id: messageId } = request.params as { channelId: string; id: string };
      const { emoji } = request.body as { emoji: string };
      const userId = (request as AuthRequest).user.id;

      const membership = await requireChannelMembership(this.db, channelId, userId);
      if (!membership) return reply.code(403).send({ error: 'Not a member of this server' });

      const [existing] = await this.db
        .select({ id: messages.id, deleted: messages.deleted })
        .from(messages)
        .where(and(eq(messages.id, messageId), eq(messages.channelId, channelId)));

      if (!existing || existing.deleted) return reply.code(404).send({ error: 'Message not found' });

      // Upsert — ignore if already reacted
      await this.db
        .insert(reactions)
        .values({ messageId, userId, emoji })
        .onConflictDoNothing();

      const [msg] = await this.db
        .select()
        .from(messages)
        .where(eq(messages.id, messageId));

      const [payload] = await buildMessagePayloads(this.db, [msg], userId);

      this.io.to(`channel:${channelId}`).emit('message:reaction', payload);

      return reply.send(payload);
    }.bind(fastify)
  );

  // DELETE /channels/:channelId/messages/:id/reactions/:emoji
  app.delete(
    '/channels/:channelId/messages/:id/reactions/:emoji',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({
          channelId: Type.String(),
          id: Type.String(),
          emoji: Type.String(),
        }),
        response: {
          200: MessageResponse,
        },
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { channelId, id: messageId, emoji } = request.params as {
        channelId: string;
        id: string;
        emoji: string;
      };
      const userId = (request as AuthRequest).user.id;

      const membership = await requireChannelMembership(this.db, channelId, userId);
      if (!membership) return reply.code(403).send({ error: 'Not a member of this server' });

      const [existing] = await this.db
        .select({ id: messages.id, deleted: messages.deleted })
        .from(messages)
        .where(and(eq(messages.id, messageId), eq(messages.channelId, channelId)));

      if (!existing || existing.deleted) return reply.code(404).send({ error: 'Message not found' });

      await this.db
        .delete(reactions)
        .where(
          and(
            eq(reactions.messageId, messageId),
            eq(reactions.userId, userId),
            eq(reactions.emoji, emoji)
          )
        );

      const [msg] = await this.db
        .select()
        .from(messages)
        .where(eq(messages.id, messageId));

      const [payload] = await buildMessagePayloads(this.db, [msg], userId);

      this.io.to(`channel:${channelId}`).emit('message:reaction', payload);

      return reply.send(payload);
    }.bind(fastify)
  );
}
